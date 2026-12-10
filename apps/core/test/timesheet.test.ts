import { TIMESHEET_TEAM_MAX_ROWS, type Agenda, type MyTimesheet, type ProjectTimesheet, type TimeEntry, type TimesheetAuditEntry, type TimesheetScope, type TimesheetSuggestions, type TimesheetTeam, type WorkItemDetail } from '@yoda/shared'
import { eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { strFromU8, unzipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agendas, events, notifications, projectMembers, timeEntries, timesheetAudit, workItems } from '../src/db/schema.js'
import { bangkokDate } from '../src/status/health.js'
import { addDays, mondayOf } from '../src/timesheet/service.js'
import { ensureSharedSpace } from '../src/projects/shared-space.js'
import { toCsv } from '../src/timesheet/export.js'
import { timesheetReminders } from '../src/timesheet/reminders.js'
import { resetDb, testDb, testDeps } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

let app: FastifyInstance
let admin: Who
let pm: Who
let dev: Who
let lead: Who
let outsider: Who
let nurse: Who

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function project(name: string, members: [Who, string[]][]): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name })).json() as { id: string }
  for (const [who, roles] of members) expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  return id
}

async function item(projectId: string, title: string, who = pm): Promise<WorkItemDetail> {
  const res = await call(who, 'POST', `/projects/${projectId}/work-items`, { title, templateKey: 'bug-fix' })
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

const today = () => bangkokDate()

async function log(who: Who, body: Record<string, unknown>): Promise<TimeEntry> {
  const res = await call(who, 'POST', '/timesheet/entries', { date: today(), minutes: 60, category: 'dev', description: 'งาน', ...body })
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

const reason = (res: { statusCode: number; json: () => unknown }) => (res.json() as { reason?: string }).reason

describe('timesheet', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    app = await makeApp()
    admin = await login(app, 'boss')
    pm = await login(app, 'pm', { staff: true, name: 'คุณพีเอ็ม' })
    dev = await login(app, 'dev', { staff: true, name: 'คุณเดฟ' })
    lead = await login(app, 'lead', { staff: true, name: 'หัวหน้าสาย' })
    outsider = await login(app, 'outsider', { staff: true })
    nurse = await login(app, 'nurse1')
  })
  afterEach(async () => {
    await app.close()
  })

  it('a person logs, reads, changes and deletes their own rows; a task implies its item and project', async () => {
    const p = await project('ระบบลงทะเบียน', [[pm, ['PM']], [dev, ['DEV']]])
    const wi = await item(p, 'แก้ login ค้าง')
    const task = wi.tasks[0]!
    const e = await log(dev, { taskId: task.id, minutes: 120, description: 'แก้ bug หน้า login', privateNote: 'เหนื่อย', startTime: '09:00', endTime: '11:00' })
    expect(e).toMatchObject({ personId: dev.id, projectId: p, projectName: 'ระบบลงทะเบียน', workItemId: wi.id, workItemTitle: 'แก้ login ค้าง', taskId: task.id, minutes: 120, privateNote: 'เหนื่อย', source: 'manual', editable: true })
    expect(e.taskLabel).toBeTruthy()

    const mine = (await call(dev, 'GET', `/timesheet/entries?from=${addDays(today(), -6)}&to=${today()}`)).json() as MyTimesheet
    expect(mine.entries.map((x) => x.id)).toEqual([e.id])
    expect(mine.today).toBe(today())

    let res = await call(dev, 'PATCH', `/timesheet/entries/${e.id}`, { minutes: 90, description: 'แก้ bug และทดสอบ' })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ minutes: 90, description: 'แก้ bug และทดสอบ', taskId: task.id })
    // Clearing the task keeps the item; another project's item is refused.
    res = await call(dev, 'PATCH', `/timesheet/entries/${e.id}`, { taskId: null })
    expect(res.json()).toMatchObject({ taskId: null, workItemId: wi.id, projectId: p })
    const other = await project('อื่น', [[dev, ['DEV']]])
    expect(reason(await call(dev, 'PATCH', `/timesheet/entries/${e.id}`, { projectId: other }))).toBe('invalid_link')

    expect((await call(dev, 'DELETE', `/timesheet/entries/${e.id}`)).statusCode).toBe(204)
    expect(((await call(dev, 'GET', `/timesheet/entries?from=${today()}&to=${today()}`)).json() as MyTimesheet).entries).toEqual([])
  })

  it('refuses future dates, more than 16 hours a day, bad steps, links the person cannot see, and requesters', async () => {
    const p = await project('ก', [[pm, ['PM']], [dev, ['DEV']]])
    const q = await project('ข', [[pm, ['PM']]])
    expect(reason(await call(dev, 'POST', '/timesheet/entries', { date: addDays(today(), 1), minutes: 60, category: 'dev', description: 'x' }))).toBe('future_date')
    expect((await call(dev, 'POST', '/timesheet/entries', { date: today(), minutes: 7, category: 'dev', description: 'x' })).statusCode).toBe(400)
    expect(reason(await call(dev, 'POST', '/timesheet/entries', { date: today(), minutes: 60, category: 'dev', description: 'x', projectId: q }))).toBe('invalid_link')
    expect(reason(await call(dev, 'POST', '/timesheet/entries', { date: today(), minutes: 60, category: 'dev', description: 'x', startTime: '10:00', endTime: '09:00' }))).toBe('time_range')
    await log(dev, { projectId: p, minutes: 900 })
    expect(reason(await call(dev, 'POST', '/timesheet/entries', { date: today(), minutes: 65, category: 'dev', description: 'x' }))).toBe('day_over_limit')
    await log(dev, { minutes: 60 })
    expect((await call(nurse, 'GET', `/timesheet/entries?from=${today()}&to=${today()}`)).statusCode).toBe(403)
    expect((await call(nurse, 'POST', '/timesheet/entries', { date: today(), minutes: 60, category: 'dev', description: 'x' })).statusCode).toBe(403)
  })

  it('a meeting link needs the person on the meeting', async () => {
    await project('ก', [[pm, ['PM']], [dev, ['DEV']]])
    const res = await call(pm, 'POST', '/agendas', { title: 'ประชุมทีม', meetingAt: `${today()}T10:00:00+07:00`, attendeeIds: [dev.id] })
    expect(res.statusCode, res.body).toBe(201)
    const ag = res.json() as Agenda
    expect((await log(dev, { agendaId: ag.id, category: 'meeting' })).agendaTitle).toBe('ประชุมทีม')
    expect(reason(await call(outsider, 'POST', '/timesheet/entries', { date: today(), minutes: 60, category: 'meeting', description: 'x', agendaId: ag.id }))).toBe('invalid_link')
  })

  it('the edit window: owners change only recent rows, an admin corrects older ones (audited, private note kept)', async () => {
    expect((await call(admin, 'PUT', '/admin/timesheet-settings', { reminderDefault: true, editWindowDays: 3 })).statusCode).toBe(200)
    expect((await call(dev, 'GET', '/admin/timesheet-settings')).statusCode).toBe(403)
    const old = addDays(today(), -5)
    expect(reason(await call(dev, 'POST', '/timesheet/entries', { date: old, minutes: 60, category: 'dev', description: 'x' }))).toBe('outside_edit_window')
    const db = await testDb()
    const [row] = await db.insert(timeEntries).values({ personId: dev.id, date: old, minutes: 60, category: 'dev', description: 'เก่า', privateNote: 'ลับ', source: 'manual', createdBy: dev.id }).returning()
    const mine = (await call(dev, 'GET', `/timesheet/entries?from=${old}&to=${today()}`)).json() as MyTimesheet
    expect(mine.entries[0]).toMatchObject({ editable: false, privateNote: 'ลับ' })
    expect(reason(await call(dev, 'PATCH', `/timesheet/entries/${row!.id}`, { minutes: 30 }))).toBe('outside_edit_window')
    expect((await call(pm, 'PATCH', `/timesheet/entries/${row!.id}`, { minutes: 30 })).statusCode).toBe(404)
    const res = await call(admin, 'PATCH', `/timesheet/entries/${row!.id}`, { minutes: 30, privateNote: 'แอดมินเขียน' })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ minutes: 30, privateNote: null })
    expect((await db.select().from(timeEntries).where(eq(timeEntries.id, row!.id)))[0]!.privateNote).toBe('ลับ')
    const audit = (await call(dev, 'GET', '/timesheet/audit')).json() as TimesheetAuditEntry[]
    expect(audit).toEqual([expect.objectContaining({ actorName: 'boss', action: 'update' })])
  })

  it('who sees whose rows: PM their project, stream lead their stream, admin all (audited), nobody else; private notes only their writer', async () => {
    const p = await project('ก', [[pm, ['PM']], [dev, ['DEV']], [lead, ['DEV']]])
    const q = await project('ข', [[admin, ['PM']], [dev, ['DEV']], [lead, ['DEV']]])
    const db = await testDb()
    const sres = await call(admin, 'POST', `/projects/${q}/streams`, { key: 'core', nameTh: 'สายหลัก', leadId: lead.id })
    expect(sres.statusCode, sres.body).toBe(201)
    const s = sres.json() as { id: string }
    const wiq = await item(q, 'งานในสาย', admin)
    await db.update(workItems).set({ streamId: s!.id }).where(eq(workItems.id, wiq.id))
    const onP = await log(dev, { projectId: p, description: 'งาน ก', privateNote: 'โน้ต ก' })
    const onQ = await log(dev, { workItemId: wiq.id, description: 'งาน ข' })
    const onQOther = await log(dev, { projectId: q, description: 'งาน ข นอกสาย' })
    await log(dev, { description: 'ไม่ระบุ' })
    const range = `from=${today()}&to=${today()}`
    const team = async (who: Who) => {
      const res = await call(who, 'GET', `/timesheet/team?${range}`)
      expect(res.statusCode, res.body).toBe(200)
      return (res.json() as TimesheetTeam).entries
    }
    const pmRows = await team(pm)
    expect(pmRows.map((e) => e.id)).toEqual([onP.id])
    expect(pmRows[0]!.privateNote).toBeNull()
    expect((await team(lead)).map((e) => e.id)).toEqual([onQ.id])
    expect((await call(outsider, 'GET', `/timesheet/team?${range}`)).statusCode).toBe(403)
    expect(((await call(outsider, 'GET', '/timesheet/scope')).json() as TimesheetScope).canViewTeam).toBe(false)
    const scope = (await call(pm, 'GET', '/timesheet/scope')).json() as TimesheetScope
    expect(scope).toMatchObject({ canViewTeam: true, admin: false, projects: [{ id: p, name: 'ก' }] })
    expect(scope.people.map((x) => x.id).sort()).toEqual([pm.id, dev.id, lead.id].sort())
    // Every read of someone else's rows is audited (PM, lead, admin), once per reader, range and filters per 10 minutes.
    const all = await team(admin)
    expect(all).toHaveLength(4)
    expect(all.every((e) => e.privateNote === null)).toBe(true)
    await team(admin)
    await team(pm)
    const actors = async () => ((await call(dev, 'GET', '/timesheet/audit')).json() as TimesheetAuditEntry[]).map((a) => `${a.actorName}:${a.action}`).sort()
    expect(await actors()).toEqual(['boss:view', 'หัวหน้าสาย:view', 'คุณพีเอ็ม:view'].sort())
    // A different range is a different read.
    expect((await call(admin, 'GET', `/timesheet/team?from=${addDays(today(), -1)}&to=${today()}`)).statusCode).toBe(200)
    expect(await actors()).toEqual(['boss:view', 'boss:view', 'หัวหน้าสาย:view', 'คุณพีเอ็ม:view'].sort())
    // Reading only one's own rows is not recorded.
    expect((await db.select().from(timesheetAudit).where(eq(timesheetAudit.subjectId, pm.id)))).toEqual([])
    // PMs read but never write others' rows.
    expect((await call(pm, 'DELETE', `/timesheet/entries/${onP.id}`)).statusCode).toBe(404)
    expect((await call(lead, 'PATCH', `/timesheet/entries/${onQOther.id}`, { minutes: 5 })).statusCode).toBe(404)
    // The person's own view keeps their note.
    expect(((await call(dev, 'GET', `/timesheet/entries?${range}`)).json() as MyTimesheet).entries.find((e) => e.id === onP.id)!.privateNote).toBe('โน้ต ก')
  })

  it('a team export that would be cut is refused; the view says so and its totals cover every row', async () => {
    const p = await project('ก', [[pm, ['PM']], [dev, ['DEV']]])
    const db = await testDb()
    const from = addDays(today(), -300)
    const rows = Array.from({ length: TIMESHEET_TEAM_MAX_ROWS + 5 }, (_, i) => ({
      personId: dev.id,
      projectId: p,
      date: addDays(from, i % 300),
      minutes: 5,
      category: 'dev' as const,
      description: `r${i}`,
      source: 'manual' as const,
      createdBy: dev.id,
    }))
    for (let i = 0; i < rows.length; i += 1000) await db.insert(timeEntries).values(rows.slice(i, i + 1000))
    const range = `from=${from}&to=${today()}`
    const view = (await call(pm, 'GET', `/timesheet/team?${range}`)).json() as TimesheetTeam
    expect(view).toMatchObject({ truncated: true, totalRows: TIMESHEET_TEAM_MAX_ROWS + 5, totalMinutes: (TIMESHEET_TEAM_MAX_ROWS + 5) * 5 })
    expect(view.entries).toHaveLength(TIMESHEET_TEAM_MAX_ROWS)
    for (const format of ['csv', 'xlsx']) {
      const res = await call(pm, 'GET', `/timesheet/export?format=${format}&scope=team&${range}`)
      expect(res.statusCode).toBe(422)
      expect(reason(res)).toBe('too_many_rows')
    }
    // A refused export is not recorded as one.
    expect(await db.select().from(timesheetAudit).where(eq(timesheetAudit.action, 'export'))).toEqual([])
    // A range that fits exports in full.
    const fits = await call(pm, 'GET', `/timesheet/export?format=csv&scope=team&from=${today()}&to=${today()}`)
    expect(fits.statusCode).toBe(200)
  })

  it('a meeting title only to who was in it; a PM role in the shared space opens no one\'s rows', async () => {
    const p = await project('ก', [[pm, ['PM']], [dev, ['DEV']]])
    const db = await testDb()
    // A meeting the PM was not in (made directly, with no attendees).
    const [ag] = await db.insert(agendas).values({ title: 'คุยเรื่องส่วนตัว', meetingAt: new Date(`${today()}T10:00:00+07:00`), endsAt: new Date(`${today()}T11:00:00+07:00`), createdBy: dev.id, attendeeIds: [] }).returning()
    await log(dev, { projectId: p, agendaId: ag!.id, category: 'meeting' })
    const pmRow = ((await call(pm, 'GET', `/timesheet/team?from=${today()}&to=${today()}`)).json() as TimesheetTeam).entries[0]!
    expect(pmRow).toMatchObject({ agendaId: ag!.id, agendaTitle: null })
    expect(((await call(admin, 'GET', `/timesheet/team?from=${today()}&to=${today()}`)).json() as TimesheetTeam).entries[0]!.agendaTitle).toBe('คุยเรื่องส่วนตัว')
    const csv = (await call(pm, 'GET', `/timesheet/export?format=csv&scope=team&from=${today()}&to=${today()}`)).body
    expect(csv).not.toContain('คุยเรื่องส่วนตัว')

    const shared = await ensureSharedSpace(db)
    await db.insert(projectMembers).values({ projectId: shared, personId: outsider.id, roles: ['PM'] }).onConflictDoUpdate({ target: [projectMembers.projectId, projectMembers.personId], set: { roles: ['PM'] } })
    await log(dev, { projectId: shared, description: 'งานส่วนกลาง' })
    expect((await call(outsider, 'GET', `/timesheet/team?from=${today()}&to=${today()}`)).statusCode).toBe(403)
  })

  it('exports CSV (BOM, formula guard, private notes only in one\'s own) and XLSX (rows and summary)', async () => {
    const p = await project('ก', [[pm, ['PM']], [dev, ['DEV']]])
    await log(dev, { projectId: p, description: '=HYPERLINK("x")', privateNote: 'ส่วนตัว', minutes: 90 })
    await log(dev, { projectId: p, description: '  ＝cmd|x', minutes: 30 })
    let res = await call(dev, 'GET', `/timesheet/export?format=csv&scope=me&from=${today()}&to=${today()}`)
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('text/csv')
    expect(res.body.startsWith('﻿')).toBe(true)
    expect(res.body).toContain('บันทึกส่วนตัว')
    expect(res.body).toContain('ส่วนตัว')
    expect(res.body).toContain(`"'=HYPERLINK(""x"")"`)
    expect(res.body).toContain("'＝cmd|x")
    // Names are not trimmed: whitespace before a formula sign is caught too.
    expect(toCsv({ header: ['a'], rows: [[' =1+1'], ['\u3000@SUM(A1)'], ['-'], ['ok - fine']] })).toBe("\ufeffa\r\n' =1+1\r\n'\u3000@SUM(A1)\r\n'-\r\nok - fine\r\n")
    expect(res.body).toContain(',1.5,')
    res = await call(pm, 'GET', `/timesheet/export?format=csv&scope=team&from=${today()}&to=${today()}`)
    expect(res.statusCode).toBe(200)
    expect(res.body).not.toContain('ส่วนตัว')
    expect(res.body).toContain('คุณเดฟ')
    expect((await call(outsider, 'GET', `/timesheet/export?format=csv&scope=team&from=${today()}&to=${today()}`)).statusCode).toBe(403)

    res = await call(pm, 'GET', `/timesheet/export?format=xlsx&scope=team&from=${today()}&to=${today()}`)
    expect(res.statusCode).toBe(200)
    const files = unzipSync(new Uint8Array(res.rawPayload))
    expect(Object.keys(files).sort()).toEqual(['[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml'])
    expect(strFromU8(files['xl/workbook.xml']!)).toContain('name="รายการ"')
    const sheet1 = strFromU8(files['xl/worksheets/sheet1.xml']!)
    expect(sheet1).toContain('=HYPERLINK(&quot;x&quot;)')
    expect(sheet1).not.toContain('<f>')
    expect(sheet1).not.toContain('ส่วนตัว')
    expect(strFromU8(files['xl/worksheets/sheet2.xml']!)).toContain('<v>2</v>')
  })

  it('suggestions from meetings and tasks the person moved; dismissed or logged ones drop out', async () => {
    const p = await project('ก', [[pm, ['PM']], [dev, ['DEV']]])
    const wi = await item(p, 'แก้ login ค้าง')
    const task = wi.tasks[0]!
    const db = await testDb()
    await db.insert(events).values({ projectId: p, workItemId: wi.id, taskId: task.id, type: 'task.assigned', actorId: dev.id })
    const ag = (await call(pm, 'POST', '/agendas', { title: 'ประชุมเช้า', meetingAt: `${today()}T09:00:00+07:00`, attendeeIds: [dev.id] })).json() as Agenda
    const get = async () => ((await call(dev, 'GET', `/timesheet/suggestions?date=${today()}`)).json() as TimesheetSuggestions).suggestions
    let s = await get()
    expect(s.map((x) => x.key)).toEqual([`meeting:${ag.id}`, `task:${task.id}`])
    expect(s[0]).toMatchObject({ kind: 'meeting', minutes: 60, category: 'meeting', description: 'ประชุมเช้า' })
    expect(s[1]).toMatchObject({ kind: 'task', projectId: p, workItemId: wi.id, workItemTitle: 'แก้ login ค้าง', minutes: null })
    // An outsider's suggestions do not include someone else's work.
    expect(((await call(outsider, 'GET', `/timesheet/suggestions?date=${today()}`)).json() as TimesheetSuggestions).suggestions).toEqual([])
    expect((await call(dev, 'POST', '/timesheet/suggestions/dismiss', { date: today(), key: `meeting:${ag.id}` })).statusCode).toBe(204)
    await log(dev, { taskId: task.id, source: 'suggestion' })
    s = await get()
    expect(s).toEqual([])
  })

  it('copies last week into empty days up to today', async () => {
    const lastWeek = addDays(today(), -7)
    await log(dev, { date: lastWeek, minutes: 120, description: 'งานประจำ' })
    const res = await call(dev, 'POST', '/timesheet/copy-week', { weekStart: mondayOf(today()) })
    expect(res.json()).toEqual({ created: 1 })
    const rows = ((await call(dev, 'GET', `/timesheet/entries?from=${today()}&to=${today()}`)).json() as MyTimesheet).entries
    expect(rows).toEqual([expect.objectContaining({ minutes: 120, description: 'งานประจำ' })])
    // A day that has rows is left alone.
    expect((await call(dev, 'POST', '/timesheet/copy-week', { weekStart: mondayOf(today()) })).json()).toEqual({ created: 0 })
  })

  it('project tab and work item time: PMs and owners, with AI cost and runner minutes', async () => {
    const p = await project('ก', [[pm, ['PM']], [dev, ['DEV']]])
    const wi = await item(p, 'งานหนึ่ง')
    await log(dev, { workItemId: wi.id, minutes: 90 })
    await log(pm, { projectId: p, minutes: 30, category: 'meeting' })
    const month = today().slice(0, 7)
    let res = await call(pm, 'GET', `/projects/${p}/timesheet?month=${month}`)
    expect(res.statusCode, res.body).toBe(200)
    const r = res.json() as ProjectTimesheet
    expect(r).toMatchObject({ month, totalMinutes: 120, aiUsd: 0, runnerMinutes: 0 })
    expect(r.byPerson.map((x) => [x.name, x.minutes])).toEqual([['คุณเดฟ', 90], ['คุณพีเอ็ม', 30]])
    expect(r.byWorkItem).toEqual(expect.arrayContaining([{ workItemId: wi.id, title: 'งานหนึ่ง', minutes: 90 }]))
    expect((await call(dev, 'GET', `/projects/${p}/timesheet`)).statusCode).toBe(403)
    res = await call(pm, 'GET', `/work-items/${wi.id}/time`)
    expect(res.json()).toEqual({ minutes: 90, runnerMinutes: 0, aiUsd: 0 })
    expect((await call(dev, 'GET', `/work-items/${wi.id}/time`)).statusCode).toBe(403)
  })

  it('prefs: defaults from the department, saved per person', async () => {
    expect((await call(dev, 'GET', '/timesheet/prefs')).json()).toEqual({ reminder: true, reminderTime: '17:30', weekly: true, days: [1, 2, 3, 4, 5] })
    await call(admin, 'PUT', '/admin/timesheet-settings', { reminderDefault: false, editWindowDays: 35 })
    expect(((await call(dev, 'GET', '/timesheet/prefs')).json() as { reminder: boolean }).reminder).toBe(false)
    const res = await call(dev, 'PUT', '/timesheet/prefs', { reminder: true, reminderTime: '16:45', weekly: false, days: [5, 1, 1] })
    expect(res.json()).toEqual({ reminder: true, reminderTime: '16:45', weekly: false, days: [1, 5] })
    expect((await call(dev, 'PUT', '/timesheet/prefs', { reminder: true, reminderTime: '25:00', weekly: false, days: [] })).statusCode).toBe(400)
  })
})

describe('timesheet reminders', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    app = await makeApp()
    admin = await login(app, 'boss')
    dev = await login(app, 'dev', { staff: true })
    pm = await login(app, 'pm', { staff: true })
    nurse = await login(app, 'nurse1')
  })
  afterEach(async () => {
    await app.close()
  })

  it('end of day: once, only to staff who logged nothing, at their time on their days; Friday: the week', async () => {
    // A Friday, 17:45 Bangkok.
    const at = new Date('2099-01-16T10:45:00Z')
    const day = '2099-01-16'
    const db = await testDb()
    for (const who of [dev, pm]) await call(who, 'PUT', '/timesheet/prefs', { reminder: true, reminderTime: '17:30', weekly: true, days: [1, 2, 3, 4, 5] })
    await call(admin, 'PUT', '/timesheet/prefs', { reminder: false, reminderTime: '17:30', weekly: false, days: [1, 2, 3, 4, 5] })
    await db.insert(timeEntries).values({ personId: pm.id, date: day, minutes: 480, category: 'dev', description: 'x', source: 'manual' })
    const deps = await testDeps()
    // dev: end of day + week; pm: week only. A second tick sends (and counts) nothing.
    expect(await timesheetReminders(deps, at)).toBe(3)
    expect(await timesheetReminders(deps, at)).toBe(0)
    expect((await call(dev, 'PUT', '/timesheet/prefs', { reminder: true, reminderTime: '23:50', weekly: true, days: [1] })).statusCode).toBe(400)
    const rows = await db.select({ personId: notifications.personId, title: notifications.title, dedupeKey: notifications.dedupeKey }).from(notifications).where(eq(notifications.kind, 'timesheet'))
    const of = (id: string) => rows.filter((r) => r.personId === id).map((r) => r.dedupeKey).sort()
    expect(of(dev.id)).toEqual([`timesheet-week:${dev.id}:2099-01-12`, `timesheet:${dev.id}:${day}`])
    expect(of(pm.id)).toEqual([`timesheet-week:${pm.id}:2099-01-12`])
    expect(of(admin.id)).toEqual([])
    expect(of(nurse.id)).toEqual([])
    expect(rows.find((r) => r.dedupeKey === `timesheet-week:${pm.id}:2099-01-12`)!.title).toContain('8')
    // Before the person's time nothing goes out.
    await db.execute(sql`delete from notifications`)
    await timesheetReminders(deps, new Date('2099-01-15T09:00:00Z'))
    expect(await db.select().from(notifications)).toEqual([])
  })
})

