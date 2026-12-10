import { readFileSync } from 'node:fs'
import type { Agenda, CalendarEvent, Discussion, MeetingConflict, TimesheetSuggestions, WorkItemDetail } from '@yoda/shared'
import { and, eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agendas, meetingAttendees, notifications, topicActions, workItems } from '../src/db/schema.js'
import { buildIcs, escapeText, foldLine, icsMethod, personalizeIcs } from '../src/meetings/ics.js'
import { meetingReminders } from '../src/meetings/reminders.js'
import { emailChannel, type MailMessage } from '../src/notifications/channels/email.js'
import { bangkokDate } from '../src/status/health.js'
import { addDays } from '../src/timesheet/service.js'
import { resetDb, testConfig, testDb, testDeps } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

let app: FastifyInstance
let admin: Who
let pm: Who
let dev: Who
let qa: Who
let outsider: Who
let nurse: Who

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({
    method,
    url,
    headers: auth(who),
    payload: payload as object | undefined,
  })
const reason = (res: { json: () => unknown }) => (res.json() as { reason?: string }).reason
const today = () => bangkokDate()
/** A Bangkok wall-clock time `days` from today. */
const at = (days: number, hhmm: string) => `${addDays(today(), days)}T${hhmm}:00+07:00`

async function project(name: string, members: [Who, string[]][]): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name })).json() as {
    id: string
  }
  for (const [who, roles] of members)
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  return id
}

async function meeting(who: Who, body: Record<string, unknown>): Promise<Agenda> {
  const res = await call(who, 'POST', '/agendas', {
    title: 'ประชุมทีม',
    meetingAt: at(2, '14:00'),
    ...body,
  })
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

async function notes(personId: string) {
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
  nurse = await login(app, 'nurse1')
})
afterEach(async () => {
  await app.close()
})

describe('meetings', () => {
  it('any member of staff books a meeting; attendees get an invite with the .ics, the creator chairs', async () => {
    const m = await meeting(dev, {
      attendeeIds: [qa.id, nurse.id],
      optionalIds: [outsider.id],
      location: 'ห้อง 3',
      onlineUrl: 'https://meet.example.org/abc',
    })
    expect(m).toMatchObject({
      chairId: dev.id,
      state: 'scheduled',
      visibility: 'staff',
      location: 'ห้อง 3',
      canEdit: true,
      myResponse: 'accepted',
      reminderMinutes: [15],
    })
    expect(Date.parse(m.endsAt) - Date.parse(m.meetingAt)).toBe(60 * 60_000)
    // A requester is never invited (D10); the chair is listed with the others.
    expect(m.attendees.map((a) => [a.id, a.role, a.response])).toEqual([
      [dev.id, 'chair', 'accepted'],
      [qa.id, 'required', 'pending'],
      [outsider.id, 'optional', 'pending'],
    ])
    const [invite] = await notes(qa.id)
    expect(invite).toMatchObject({
      title: 'คุณได้รับเชิญประชุม: ประชุมทีม',
      link: `/agendas/${m.id}`,
    })
    expect(icsMethod(invite!.ics!)).toBe('REQUEST')
    expect(invite!.ics).toContain(`UID:meeting-${m.id}@yoda`)
    expect(invite!.ics).toContain('SEQUENCE:0')
    expect(await notes(dev.id)).toEqual([])
    // The 1.58 column stays as a mirror for one release.
    const [row] = await (await testDb()).select({ ids: agendas.attendeeIds }).from(agendas).where(eq(agendas.id, m.id))
    expect(row!.ids.sort()).toEqual([qa.id, outsider.id].sort())

    expect(
      (
        await call(nurse, 'POST', '/agendas', {
          title: 'x',
          meetingAt: at(1, '10:00'),
        })
      ).statusCode,
    ).toBe(403)
    expect(
      reason(
        await call(dev, 'POST', '/agendas', {
          title: 'x',
          meetingAt: at(1, '10:00'),
          endsAt: at(1, '09:00'),
        }),
      ),
    ).toBe('time_range')
    expect((await call(dev, 'GET', '/agendas/permissions')).json()).toEqual({
      canEdit: false,
      canCreate: true,
    })
  })

  it('who edits: organiser, chair, the project PMs, admins; a PM of another project does not (review M2)', async () => {
    const p = await project('ระบบลงทะเบียน', [
      [pm, ['PM']],
      [dev, ['DEV']],
      [qa, ['QC']],
    ])
    const other = await project('อื่น', [[outsider, ['PM']]])
    void other
    const proj = await meeting(dev, { projectId: p, attendeeIds: [qa.id] })
    expect((await call(qa, 'PATCH', `/agendas/${proj.id}`, { title: 'แก้' })).statusCode).toBe(403)
    expect((await call(outsider, 'PATCH', `/agendas/${proj.id}`, { title: 'แก้' })).statusCode).toBe(403)
    expect((await call(pm, 'PATCH', `/agendas/${proj.id}`, { location: 'ห้อง 5' })).statusCode).toBe(200)
    expect(
      (
        await call(admin, 'PATCH', `/agendas/${proj.id}`, {
          description: 'วาระ',
        })
      ).statusCode,
    ).toBe(200)
    const dept = await meeting(dev, { attendeeIds: [qa.id] })
    // A PM of another project (outsider) neither moves, cancels, deletes nor re-chairs a staff member's own meeting,
    // and nobody is sent anything in its name.
    const before = (await notes(qa.id)).length
    expect((await call(outsider, 'PATCH', `/agendas/${dept.id}`, { meetingAt: at(3, '09:00') })).statusCode).toBe(403)
    expect((await call(outsider, 'POST', `/agendas/${dept.id}/cancel`, {})).statusCode).toBe(403)
    expect((await call(outsider, 'DELETE', `/agendas/${dept.id}`)).statusCode).toBe(403)
    expect((await call(outsider, 'PUT', `/agendas/${dept.id}/chair`, { chairId: outsider.id })).statusCode).toBe(403)
    expect((await call(pm, 'PATCH', `/agendas/${dept.id}`, { location: 'ห้อง 1' })).statusCode).toBe(403)
    expect((await notes(qa.id)).length).toBe(before)
    expect(((await call(outsider, 'GET', `/agendas/${dept.id}`)).json() as Agenda).canEdit).toBe(false)
    expect((await call(outsider, 'GET', '/agendas/permissions')).json()).toEqual({ canEdit: false, canCreate: true })
    expect((await call(admin, 'PATCH', `/agendas/${dept.id}`, { location: 'ห้อง 1' })).statusCode).toBe(200)
    expect((await call(qa, 'DELETE', `/agendas/${dept.id}`)).statusCode).toBe(403)
    // A chair named by the creator edits too.
    expect((await call(dev, 'PUT', `/agendas/${dept.id}/chair`, { chairId: qa.id })).statusCode).toBe(200)
    const after = (await call(qa, 'PATCH', `/agendas/${dept.id}`, { title: 'ประชุมใหม่' })).json() as Agenda
    expect(after.attendees.find((a) => a.id === qa.id)?.role).toBe('chair')
    // A project the person cannot see is refused.
    expect(
      reason(
        await call(dev, 'POST', '/agendas', {
          title: 'x',
          meetingAt: at(1, '10:00'),
          projectId: other,
        }),
      ),
    ).toBe('invalid_project')
  })

  it("a project meeting shows only its title, time and attendees to staff outside the project (review M1)", async () => {
    const p = await project('โครงการลับ', [
      [pm, ['PM']],
      [dev, ['DEV']],
    ])
    const m = await meeting(pm, {
      projectId: p,
      attendeeIds: [qa.id],
      location: 'ห้องผู้บริหาร',
      onlineUrl: 'https://meet.example.org/secret',
      description: 'งบประมาณปีหน้า',
      extraPoints: ['เรื่องบุคลากร'],
    })
    expect((await call(pm, 'PATCH', `/agendas/${m.id}`, { generalNotes: 'ตัดงบ 20%' })).statusCode).toBe(200)
    const secret = ['ห้องผู้บริหาร', 'meet.example.org', 'งบประมาณปีหน้า', 'เรื่องบุคลากร', 'ตัดงบ 20%', 'โครงการลับ']

    // Outside the project and not invited: the title, time and attendees only, everywhere.
    const one = await call(outsider, 'GET', `/agendas/${m.id}`)
    expect(one.statusCode).toBe(200)
    const limited = one.json() as Agenda
    expect(limited).toMatchObject({ id: m.id, title: 'ประชุมทีม', limited: true, projectId: null, projectName: null, location: '', onlineUrl: null, description: '', generalNotes: '', extraPoints: [], items: [], canEdit: false })
    expect(limited.attendees.map((a) => a.id).sort()).toEqual([pm.id, qa.id].sort())
    const list = await call(outsider, 'GET', '/agendas')
    for (const text of secret) expect(list.body).not.toContain(text)
    expect((list.json() as Agenda[]).find((a) => a.id === m.id)?.limited).toBe(true)
    expect((await call(outsider, 'GET', `/agendas?projectId=${p}`)).statusCode).toBe(404)
    const ics = await call(outsider, 'GET', `/agendas/${m.id}/meeting.ics`)
    expect(ics.statusCode).toBe(200)
    for (const text of ['ห้องผู้บริหาร', 'meet.example.org', 'งบประมาณปีหน้า']) expect(ics.body).not.toContain(text)
    expect(ics.body).toContain('SUMMARY:ประชุมทีม')

    // A member of the project (not invited), an attendee from outside it and an admin read everything.
    for (const who of [dev, qa, admin]) {
      const full = (await call(who, 'GET', `/agendas/${m.id}`)).json() as Agenda
      expect(full).toMatchObject({ limited: false, projectId: p, projectName: 'โครงการลับ', generalNotes: 'ตัดงบ 20%', onlineUrl: 'https://meet.example.org/secret' })
    }
    expect(((await call(dev, 'GET', `/agendas?projectId=${p}`)).json() as Agenda[]).map((a) => a.id)).toEqual([m.id])
    expect((await call(dev, 'GET', `/agendas/${m.id}/meeting.ics`)).body).toContain('meet.example.org')
  })

  it('a private meeting: only its people and admins see it; others get busy time without the title', async () => {
    const m = await meeting(dev, {
      title: 'คุยเรื่องส่วนตัว',
      visibility: 'private',
      attendeeIds: [qa.id],
    })
    expect((await call(qa, 'GET', `/agendas/${m.id}`)).statusCode).toBe(200)
    expect((await call(admin, 'GET', `/agendas/${m.id}`)).statusCode).toBe(200)
    expect((await call(outsider, 'GET', `/agendas/${m.id}`)).statusCode).toBe(404)
    expect((await call(outsider, 'GET', `/agendas/${m.id}/agenda-items`)).statusCode).toBe(404)
    expect((await call(outsider, 'GET', `/agendas/${m.id}/meeting.ics`)).statusCode).toBe(404)
    expect(
      (
        await call(outsider, 'POST', `/agendas/${m.id}/response`, {
          response: 'accepted',
        })
      ).statusCode,
    ).toBe(404)
    expect(((await call(outsider, 'GET', '/agendas')).json() as Agenda[]).map((a) => a.id)).not.toContain(m.id)
    expect(((await call(qa, 'GET', '/agendas')).json() as Agenda[]).map((a) => a.id)).toContain(m.id)
    const busy = (
      await call(outsider, 'POST', '/meetings/conflicts', {
        personIds: [qa.id],
        meetingAt: m.meetingAt,
        endsAt: m.endsAt,
      })
    ).json() as MeetingConflict[]
    expect(busy).toEqual([expect.objectContaining({ personId: qa.id, agendaId: null, title: null })])
    const seen = (
      await call(dev, 'POST', '/meetings/conflicts', {
        personIds: [qa.id],
        meetingAt: m.meetingAt,
        endsAt: m.endsAt,
      })
    ).json() as MeetingConflict[]
    expect(seen[0]).toMatchObject({ agendaId: m.id, title: 'คุยเรื่องส่วนตัว' })
    // The meeting itself is not a conflict while it is being edited.
    expect(
      (
        await call(dev, 'POST', '/meetings/conflicts', {
          personIds: [qa.id],
          meetingAt: m.meetingAt,
          endsAt: m.endsAt,
          excludeId: m.id,
        })
      ).json(),
    ).toEqual([])
  })

  it('a new time asks everyone again (SEQUENCE + 1); people added get an invite, people removed a cancellation', async () => {
    const m = await meeting(dev, { attendeeIds: [qa.id, pm.id] })
    expect(
      (
        await call(qa, 'POST', `/agendas/${m.id}/response`, {
          response: 'accepted',
        })
      ).statusCode,
    ).toBe(200)
    const res = await call(dev, 'PATCH', `/agendas/${m.id}`, {
      meetingAt: at(3, '09:00'),
      attendeeIds: [qa.id, outsider.id],
    })
    expect(res.statusCode, res.body).toBe(200)
    const after = res.json() as Agenda
    expect(Date.parse(after.endsAt) - Date.parse(after.meetingAt)).toBe(60 * 60_000)
    expect(after.attendees.find((a) => a.id === qa.id)?.response).toBe('pending')
    const qaNotes = await notes(qa.id)
    expect(qaNotes.map((n) => n.title)).toEqual(['คุณได้รับเชิญประชุม: ประชุมทีม', 'การประชุมมีการเปลี่ยนแปลง: ประชุมทีม'])
    expect(qaNotes[1]!.ics).toContain('SEQUENCE:1')
    expect((await notes(outsider.id)).map((n) => n.title)).toEqual(['คุณได้รับเชิญประชุม: ประชุมทีม'])
    const removed = await notes(pm.id)
    expect(removed.at(-1)).toMatchObject({
      title: 'คุณไม่ได้อยู่ในรายชื่อประชุมนี้แล้ว: ประชุมทีม',
      link: null,
    })
    expect(icsMethod(removed.at(-1)!.ics!)).toBe('CANCEL')
    // A description change tells nobody.
    await call(dev, 'PATCH', `/agendas/${m.id}`, {
      description: 'เพิ่มรายละเอียด',
    })
    expect(await notes(qa.id)).toHaveLength(2)
    // Minutes mark it held.
    expect(
      (
        (
          await call(dev, 'PATCH', `/agendas/${m.id}`, {
            generalNotes: 'สรุป: ตกลงตามข้อ 1',
          })
        ).json() as Agenda
      ).state,
    ).toBe('held')
  })

  it('answers: only someone invited; the chair hears once when someone declines', async () => {
    const m = await meeting(dev, { attendeeIds: [qa.id] })
    expect(
      reason(
        await call(outsider, 'POST', `/agendas/${m.id}/response`, {
          response: 'accepted',
        }),
      ),
    ).toBe('not_invited')
    const res = await call(qa, 'POST', `/agendas/${m.id}/response`, {
      response: 'declined',
      comment: 'ติดผ่าตัด',
    })
    expect((res.json() as Agenda).myResponse).toBe('declined')
    await call(qa, 'POST', `/agendas/${m.id}/response`, {
      response: 'tentative',
    })
    await call(qa, 'POST', `/agendas/${m.id}/response`, {
      response: 'declined',
    })
    const chair = await notes(dev.id)
    expect(chair).toHaveLength(1)
    expect(chair[0]).toMatchObject({ title: 'คุณคิวเอ ไม่เข้าร่วมประชุม: ประชุมทีม' })
    expect(chair[0]!.body).toContain('ติดผ่าตัด')
  })

  it('cancelling keeps the meeting, sends METHOD:CANCEL and takes its topics back to open', async () => {
    const p = await project('ก', [
      [pm, ['PM']],
      [dev, ['DEV']],
      [qa, ['QC']],
    ])
    const d = (
      await call(dev, 'POST', '/discussions', {
        projectId: p,
        question: 'ใช้ระบบไหน',
        details: 'รายละเอียด',
        requestBrief: false,
      })
    ).json() as Discussion
    const m = await meeting(dev, { projectId: p, attendeeIds: [qa.id] })
    expect(
      (
        await call(dev, 'POST', `/discussions/${d.id}/agenda-items`, {
          agendaId: m.id,
          makeDeck: false,
        })
      ).statusCode,
    ).toBe(201)
    expect(((await call(dev, 'GET', `/discussions/${d.id}`)).json() as Discussion).state).toBe('scheduled')
    expect((await call(qa, 'POST', `/agendas/${m.id}/cancel`, {})).statusCode).toBe(403)
    const res = await call(dev, 'POST', `/agendas/${m.id}/cancel`, {
      reason: 'เลื่อนไปปีหน้า',
    })
    expect((res.json() as Agenda).state).toBe('cancelled')
    const cancel = (await notes(qa.id)).at(-1)!
    expect(cancel.title).toBe('ยกเลิกการประชุม: ประชุมทีม')
    expect(cancel.body).toContain('เลื่อนไปปีหน้า')
    expect(icsMethod(cancel.ics!)).toBe('CANCEL')
    expect(cancel.ics).toContain('STATUS:CANCELLED')
    expect(((await call(dev, 'GET', `/discussions/${d.id}`)).json() as Discussion).state).toBe('open')
    expect(reason(await call(dev, 'PATCH', `/agendas/${m.id}`, { title: 'x' }))).toBe('cancelled')
    expect(
      reason(
        await call(qa, 'POST', `/agendas/${m.id}/response`, {
          response: 'accepted',
        }),
      ),
    ).toBe('cancelled')
  })

  it('downloads one meeting as .ics (PUBLISH, Bangkok time, no addresses)', async () => {
    const m = await meeting(dev, {
      title: 'ทบทวน, แผน; Q1',
      meetingAt: '2026-12-24T14:00:00+07:00',
      endsAt: '2026-12-24T15:30:00+07:00',
      attendeeIds: [qa.id],
    })
    const res = await call(qa, 'GET', `/agendas/${m.id}/meeting.ics`)
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('text/calendar')
    expect(res.body).toContain('METHOD:PUBLISH')
    expect(res.body).toContain('DTSTART;TZID=Asia/Bangkok:20261224T140000')
    expect(res.body).toContain('DTEND;TZID=Asia/Bangkok:20261224T153000')
    expect(res.body).toContain('SUMMARY:ทบทวน\\, แผน\\; Q1')
    expect(res.body).toContain('BEGIN:VTIMEZONE')
    expect(res.body).not.toContain('mailto:')
    expect((await call(nurse, 'GET', `/agendas/${m.id}/meeting.ics`)).statusCode).toBe(403)
  })
})

describe('calendar', () => {
  it("my calendar: my meetings, my items due, my projects' trains and releases, my actions due; a project calendar for members", async () => {
    const p = await project('ระบบลงทะเบียน', [
      [pm, ['PM']],
      [dev, ['DEV']],
    ])
    const q = await project('อื่น', [[pm, ['PM']]])
    const mine = await meeting(pm, {
      projectId: p,
      attendeeIds: [dev.id],
      meetingAt: at(1, '10:00'),
    })
    await meeting(pm, {
      title: 'ไม่ได้ชวน',
      projectId: p,
      meetingAt: at(1, '13:00'),
    })
    const wi = (
      await call(pm, 'POST', `/projects/${p}/work-items`, {
        title: 'แก้ login ค้าง',
        templateKey: 'bug-fix',
      })
    ).json() as WorkItemDetail
    const db = await testDb()
    await db
      .update(workItems)
      .set({ targetDate: addDays(today(), 3), ownerId: dev.id })
      .where(eq(workItems.id, wi.id))
    expect(
      (
        await call(pm, 'POST', `/projects/${p}/releases`, {
          name: 'รุ่นธันวา',
          targetDate: addDays(today(), 5),
        })
      ).statusCode,
    ).toBe(201)
    expect(
      (
        await call(pm, 'POST', `/projects/${p}/release-trains`, {
          name: 'ขบวนรายสัปดาห์',
          cadence: 'weekly',
          day: 3,
          time: '10:00',
          leadDays: 2,
        })
      ).statusCode,
    ).toBe(201)
    const d = (
      await call(dev, 'POST', '/discussions', {
        projectId: p,
        question: 'ใช้ระบบไหน',
        details: 'x',
        requestBrief: false,
      })
    ).json() as Discussion
    await db.insert(topicActions).values({
      discussionId: d.id,
      projectId: p,
      kind: 'todo',
      title: 'ส่งสรุปให้ทีม',
      state: 'open',
      ownerId: dev.id,
      dueDate: addDays(today(), 2),
      createdBy: pm.id,
      source: 'person',
    })
    const range = `from=${today()}&to=${addDays(today(), 13)}`

    const cal = (await call(dev, 'GET', `/calendar?${range}`)).json() as CalendarEvent[]
    const kinds = (k: string) => cal.filter((e) => e.kind === k)
    expect(kinds('meeting').map((e) => [e.title, e.response])).toEqual([['ประชุมทีม', 'pending']])
    expect(kinds('due').map((e) => e.title)).toEqual(['แก้ login ค้าง'])
    expect(kinds('release').map((e) => e.start)).toEqual([addDays(today(), 5)])
    expect(kinds('train_departure').length).toBe(2)
    expect(kinds('train_cutoff').length).toBeGreaterThanOrEqual(2)
    expect(kinds('action').map((e) => e.title)).toEqual(['ส่งสรุปให้ทีม'])
    expect(cal.find((e) => e.kind === 'meeting')!.link).toBe(`/agendas/${mine.id}`)

    const proj = (await call(dev, 'GET', `/calendar?${range}&scope=project&projectId=${p}`)).json() as CalendarEvent[]
    expect(
      proj
        .filter((e) => e.kind === 'meeting')
        .map((e) => e.title)
        .sort(),
    ).toEqual(['ประชุมทีม', 'ไม่ได้ชวน'])
    expect((await call(dev, 'GET', `/calendar?${range}&scope=project&projectId=${q}`)).statusCode).toBe(404)
    expect(reason(await call(dev, 'GET', `/calendar?from=${today()}&to=${addDays(today(), 90)}`))).toBe('range_too_long')
    expect((await call(nurse, 'GET', `/calendar?${range}`)).statusCode).toBe(403)
  })

  it('the timesheet suggests a meeting with its real length, not a cancelled one or one I declined', async () => {
    const long = await meeting(pm, {
      title: 'ยาว',
      meetingAt: `${today()}T00:10:00+07:00`,
      endsAt: `${today()}T01:40:00+07:00`,
      attendeeIds: [dev.id],
    })
    const declined = await meeting(pm, {
      title: 'ไม่ไป',
      meetingAt: `${today()}T00:20:00+07:00`,
      attendeeIds: [dev.id],
    })
    const cancelled = await meeting(pm, {
      title: 'ยกเลิก',
      meetingAt: `${today()}T00:30:00+07:00`,
      attendeeIds: [dev.id],
    })
    await call(dev, 'POST', `/agendas/${declined.id}/response`, {
      response: 'declined',
    })
    await call(pm, 'POST', `/agendas/${cancelled.id}/cancel`, {})
    const s = (await call(dev, 'GET', `/timesheet/suggestions?date=${today()}`)).json() as TimesheetSuggestions
    const meetings = s.suggestions.filter((x) => x.kind === 'meeting')
    expect(meetings.map((x) => [x.agendaId, x.minutes])).toEqual([[long.id, 90]])
  })
})

describe('meeting reminders', () => {
  it("reminds each attendee once at the offset, sends the opt-in digest, the chair's day-before and after nudges", async () => {
    const deps = await testDeps()
    const db = deps.db
    const m = await meeting(pm, {
      meetingAt: at(1, '10:00'),
      attendeeIds: [dev.id, qa.id],
      reminderMinutes: [60, 15],
    })
    const late = await meeting(pm, {
      title: 'ด่วน',
      meetingAt: at(1, '16:00'),
      attendeeIds: [dev.id],
      reminderMinutes: [120, 15],
    })
    await call(qa, 'POST', `/agendas/${m.id}/response`, {
      response: 'declined',
    })

    // The day before, the chair's agenda nudge.
    await meetingReminders(deps, new Date(`${today()}T15:30:00+07:00`))
    await meetingReminders(deps, new Date(`${today()}T15:35:00+07:00`))
    expect((await notes(pm.id)).filter((n) => n.title.startsWith('วาระพรุ่งนี้')).map((n) => n.title)).toEqual([
      'วาระพรุ่งนี้: ประชุมทีม',
      'วาระพรุ่งนี้: ด่วน',
    ])

    // The digest: only for people who turned it on.
    expect((await call(dev, 'PUT', '/me/meeting-prefs', { digest: true })).json()).toEqual({ digest: true })
    await meetingReminders(deps, new Date(`${addDays(today(), 1)}T08:05:00+07:00`))
    const digest = (await notes(dev.id)).filter((n) => n.title.startsWith('ประชุมวันนี้'))
    expect(digest).toHaveLength(1)
    expect(digest[0]!.body).toContain('ประชุมทีม')
    expect((await notes(qa.id)).filter((n) => n.title.startsWith('ประชุมวันนี้'))).toHaveLength(0)

    const start = new Date(m.meetingAt)
    // 70 minutes before: nothing; 58 minutes before: the 60-minute reminder (once); 14 minutes before: the 15-minute one.
    await meetingReminders(deps, new Date(start.getTime() - 70 * 60_000))
    expect((await notes(dev.id)).filter((n) => n.title.startsWith('อีก'))).toHaveLength(0)
    await meetingReminders(deps, new Date(start.getTime() - 58 * 60_000))
    await meetingReminders(deps, new Date(start.getTime() - 56 * 60_000))
    await meetingReminders(deps, new Date(start.getTime() - 14 * 60_000))
    expect((await notes(dev.id)).filter((n) => n.title.startsWith('อีก')).map((n) => n.title)).toEqual([
      'อีก 1 ชม. ประชุม: ประชุมทีม',
      'อีก 15 นาที ประชุม: ประชุมทีม',
    ])
    expect((await notes(qa.id)).filter((n) => n.title.startsWith('อีก'))).toHaveLength(0)

    // 10 minutes before the second meeting: one reminder, not every offset at once.
    await meetingReminders(deps, new Date(Date.parse(late.meetingAt) - 10 * 60_000))
    expect((await notes(dev.id)).filter((n) => n.title.endsWith('ด่วน') && n.title.startsWith('อีก')).map((n) => n.title)).toEqual([
      'อีก 15 นาที ประชุม: ด่วน',
    ])

    // After the end: held, and the chair is asked for the outcome once.
    const after = new Date(Date.parse(m.endsAt) + 10 * 60_000)
    await meetingReminders(deps, after)
    await meetingReminders(deps, new Date(after.getTime() + 5 * 60_000))
    expect((await notes(pm.id)).filter((n) => n.title === 'บันทึกผลการประชุม: ประชุมทีม')).toHaveLength(1)
    const [row] = await db.select({ state: agendas.state }).from(agendas).where(eq(agendas.id, m.id))
    expect(row!.state).toBe('held')
  })
})

describe('.ics', () => {
  const base = {
    id: '00000000-0000-4000-8000-000000000001',
    sequence: 2,
    title: 'ประชุมทีมระบบลงทะเบียนเพื่อทบทวนแผนการพัฒนาระบบในไตรมาสแรกของปีหน้า',
    description: 'บรรทัดแรก\nบรรทัดสอง',
    location: 'ห้อง 3',
    onlineUrl: null,
    url: 'https://portal.example.org/agendas/1',
    meetingAt: new Date('2026-12-10T07:00:00Z'),
    endsAt: new Date('2026-12-10T08:00:00Z'),
    organizerName: 'คุณพีเอ็ม',
    cancelled: false,
  }

  it('folds at 75 octets without splitting a Thai character, escapes text, CRLF line ends', () => {
    expect(escapeText('a,b;c\\d\ne')).toBe('a\\,b\\;c\\\\d\\ne')
    const folded = foldLine(`SUMMARY:${base.title}`)
    for (const line of folded.split('\r\n')) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75)
    expect(folded.replace(/\r\n /g, '')).toBe(`SUMMARY:${base.title}`)
    const ics = buildIcs(base, 'REQUEST', new Date('2026-12-01T00:00:00Z'))
    expect(ics.split('\r\n').every((l) => !l.includes('\n'))).toBe(true)
    expect(ics).toContain('DTSTART;TZID=Asia/Bangkok:20261210T140000')
    expect(ics).toContain('DTSTAMP:20261201T000000Z')
    expect(ics).toContain('SEQUENCE:2')
    expect(ics).toContain('STATUS:CONFIRMED')
  })

  it('the email channel attaches the invite with the sender and recipient filled in', async () => {
    const sent: MailMessage[] = []
    const config = {
      ...testConfig(),
      smtpHost: 'smtp.example.org',
      mailFrom: 'Yoda <yoda@example.org>',
      portalUrl: 'https://portal.example.org',
    }
    const ch = emailChannel({
      config,
      mailTransport: { sendMail: async (m) => void sent.push(m) },
    })
    const ics = buildIcs(base, 'CANCEL')
    await ch.send({ personId: 'x', email: 'dev@example.org' }, { title: 'ยกเลิก', body: '', url: 'https://portal.example.org', ics })
    expect(sent[0]!.icalEvent).toMatchObject({
      method: 'CANCEL',
      filename: 'cancel.ics',
    })
    const content = sent[0]!.icalEvent!.content.replace(/\r\n /g, '')
    expect(content).toContain('ORGANIZER;CN="คุณพีเอ็ม":mailto:yoda@example.org')
    expect(content).toContain(':mailto:dev@example.org')
    expect(personalizeIcs(ics, 'a@b.c', 'x@y.z')).not.toContain('@invalid')
    // A plain notification carries no attachment.
    await ch.send({ personId: 'x', email: 'dev@example.org' }, { title: 'งาน', body: '', url: 'https://portal.example.org' })
    expect(sent[1]!.icalEvent).toBeUndefined()
  })

  it('review lows: reminders after a new time, one slot of busy times, topic minutes, no invites to the past, .ics placeholders', async () => {
    const deps = await testDeps()
    const p = await project('ก', [
      [pm, ['PM']],
      [dev, ['DEV']],
    ])
    // L1: a reminder already sent goes again after the meeting moves.
    const m = await meeting(pm, { meetingAt: at(1, '10:00'), attendeeIds: [dev.id], reminderMinutes: [15] })
    const remind = async (iso: string) => {
      await meetingReminders(deps, new Date(new Date(iso).getTime() - 14 * 60_000))
      return (await notes(dev.id)).filter((n) => n.title.startsWith('อีก')).length
    }
    expect(await remind(m.meetingAt)).toBe(1)
    const moved = (await call(pm, 'PATCH', `/agendas/${m.id}`, { meetingAt: at(1, '13:00'), endsAt: at(1, '14:00') })).json() as Agenda
    expect(await remind(moved.meetingAt)).toBe(2)
    expect(await remind(moved.meetingAt)).toBe(2)

    // L2: busy times one slot at a time; someone's answer only on a meeting the caller sees.
    const busy = (from: string, to: string, who: Who = outsider) => call(who, 'POST', '/meetings/conflicts', { personIds: [dev.id], meetingAt: from, endsAt: to })
    expect(reason(await busy(at(1, '00:00'), at(30, '00:00')))).toBe('time_range')
    const priv = await meeting(pm, { title: 'ส่วนตัว', meetingAt: at(2, '09:00'), attendeeIds: [dev.id], visibility: 'private' })
    const seen = (await busy(at(2, '08:00'), at(2, '12:00'))).json() as MeetingConflict[]
    expect(seen.find((c) => c.meetingAt === priv.meetingAt)).toMatchObject({ agendaId: null, title: null, response: null })

    // L3: the organiser of a meeting a topic is on may arrange it, but its minutes and outcome are the topic's managers'
    // (and, since 1.69.0, the minutes also the meeting's chair's: here someone else chairs).
    const d = (await call(pm, 'POST', '/discussions', { projectId: p, question: 'เลือกระบบ', details: 'x', requestBrief: false })).json() as Discussion
    const own = await meeting(dev, { attendeeIds: [pm.id], chairId: pm.id })
    const item = (await call(dev, 'POST', `/discussions/${d.id}/agenda-items`, { agendaId: own.id, makeDeck: false })).json() as { id: string }
    expect((await call(dev, 'PATCH', `/agenda-items/${item.id}`, { minutesAllowed: 30 })).statusCode).toBe(200)
    expect((await call(dev, 'PATCH', `/agenda-items/${item.id}`, { notes: 'ตกลงใช้ A' })).statusCode).toBe(403)
    expect((await call(dev, 'PATCH', `/agenda-items/${item.id}`, { outcome: 'decided' })).statusCode).toBe(403)
    expect((await call(pm, 'PATCH', `/agenda-items/${item.id}`, { notes: 'ตกลงใช้ A' })).statusCode).toBe(200)

    // L5: a meeting booked after it ended (to keep its record) invites nobody.
    const before = (await notes(qa.id)).length
    await meeting(pm, { title: 'เมื่อวาน', meetingAt: at(-1, '10:00'), attendeeIds: [qa.id] })
    expect((await notes(qa.id)).length).toBe(before)

    // L7: only the ORGANIZER and ATTENDEE lines get the addresses.
    const ics = buildIcs({ ...base, description: 'ส่งถึง mailto:attendee@invalid และ mailto:organizer@invalid' }, 'REQUEST')
    const filled = personalizeIcs(ics, 'Yoda <yoda@example.org>', 'dev@example.org').replace(/\r\n /g, '')
    expect(filled).toMatch(/\r\nORGANIZER;[^\r]*:mailto:yoda@example\.org\r\n/)
    expect(filled).toMatch(/\r\nATTENDEE;[^\r]*:mailto:dev@example\.org\r\n/)
    expect(filled).toContain('mailto:attendee@invalid และ mailto:organizer@invalid')
  })
})

describe('migration 0082', () => {
  it('copies attendee_ids and the chair into meeting_attendees (chair accepted, the rest pending, unknown ids dropped)', async () => {
    const db = await testDb()
    const [a] = await db
      .insert(agendas)
      .values({
        title: 'เก่า',
        meetingAt: new Date(),
        endsAt: new Date(Date.now() + 3600_000),
        createdBy: pm.id,
        chairId: pm.id,
        attendeeIds: [dev.id, qa.id, pm.id, '00000000-0000-4000-8000-0000000000ff'],
      })
      .returning()
    const sqlText = readFileSync(new URL('../drizzle/0082_meetings.sql', import.meta.url), 'utf8')
    const copies = sqlText
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter((s) => s.startsWith('INSERT INTO "meeting_attendees"'))
    expect(copies).toHaveLength(2)
    for (const s of copies) await db.execute(sql.raw(s))
    const rows = await db.select().from(meetingAttendees).where(eq(meetingAttendees.agendaId, a!.id))
    expect(rows.map((r) => [r.personId, r.role, r.response]).sort()).toEqual(
      [
        [pm.id, 'chair', 'accepted'],
        [dev.id, 'required', 'pending'],
        [qa.id, 'required', 'pending'],
      ].sort(),
    )
  })
})
