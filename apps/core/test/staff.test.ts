import type { HrAuditEntry, HrGrant, HrMe, MyHrAuditEntry, OrgUnit, StaffDetail, StaffImportResult, StaffProfile, TeamMember, UiConfig } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hrAudit, reportingLines } from '../src/db/schema.js'
import { bangkokDate } from '../src/status/health.js'
import { addDays } from '../src/timesheet/service.js'
import { resetDb, testDb } from './helpers.js'
import { signToken } from './jwt.js'
import { auth, login, makeApp, type Who } from './support.js'

/**
 * Staff directory, phase 1 (docs/design/staff-management-proposal.md §7.1, §12): every row of the permissions table
 * phase 1 touches, per role and direction.
 */

let app: FastifyInstance
let boss: Who // Yoda administrator, no HR grant
let hr: Who // HR admin
let viewer: Who // HR viewer
let sup: Who // a supervisor
let dev: Who // a staff member reporting to sup
let other: Who // a staff member reporting to nobody
let newbie: Who // staff, signed in, no record
let nurse: Who // a requester

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
const call = (who: Who, method: Method, url: string, payload?: unknown) => app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })
const ok = async <T>(who: Who, method: Method, url: string, payload?: unknown, status = 200): Promise<T> => {
  const res = await call(who, method, url, payload)
  expect(res.statusCode, `${method} ${url}: ${res.body}`).toBe(status)
  return (res.body ? res.json() : undefined) as T
}
const today = () => bangkokDate()

const ids: Record<string, string> = {}

async function setUp(): Promise<void> {
  await ok(boss, 'PUT', '/admin/staff-module', { enabled: true })
  await ok(boss, 'POST', '/hr/grants', { personId: hr.id, grant: 'hr_admin' }, 201)
  const unit = await ok<OrgUnit>(hr, 'POST', '/hr/units', { code: 'DEV', nameTh: 'งานพัฒนาระบบ' }, 201)
  ids.unit = unit.id
  for (const [key, who, emp, position] of [
    ['hr', hr, '000233', 'เจ้าหน้าที่บริหารงานทั่วไป'],
    ['viewer', viewer, '000355', 'นักวิชาการคอมพิวเตอร์'],
    ['sup', sup, '000412', 'หัวหน้างาน'],
    ['dev', dev, '000587', 'นักวิชาการคอมพิวเตอร์'],
    ['other', other, '000611', 'นักวิเคราะห์ระบบ'],
  ] as const) {
    const p = await ok<StaffDetail>(hr, 'POST', '/hr/staff', { employeeId: emp, name: key, position, unitId: unit.id, personId: who.id }, 201)
    ids[key] = p.id
  }
  await ok(hr, 'POST', `/hr/staff/${ids.dev}/supervisor`, { supervisorId: ids.sup, validFrom: addDays(today(), -30), reason: 'ตั้งต้น' })
  await ok(hr, 'POST', '/hr/grants', { personId: viewer.id, grant: 'hr_viewer' }, 201)
}

describe('staff directory (phase 1)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    app = await makeApp()
    boss = await login(app, 'boss')
    hr = await login(app, 'hr', { staff: true, name: 'ปรียา บุคคล' })
    viewer = await login(app, 'viewer', { staff: true, name: 'ธนา บริการ' })
    sup = await login(app, 'sup', { staff: true, name: 'กมล วิชาการ' })
    dev = await login(app, 'dev', { staff: true, name: 'สมใจ ทดสอบ' })
    other = await login(app, 'other', { staff: true, name: 'นภา ข้อมูล' })
    newbie = await login(app, 'newbie', { staff: true, name: 'ผู้มาใหม่' })
    nurse = await login(app, 'nurse1')
  })
  afterEach(async () => {
    await app.close()
  })

  it('is off by default: the menu flag is off, /hr/me says so and every other route is 404, even for an HR admin', async () => {
    expect((await ok<UiConfig>(dev, 'GET', '/ui-config')).staffModule).toBe(false)
    expect(await ok<HrMe>(dev, 'GET', '/hr/me')).toMatchObject({ module: false, enrolled: false })
    // Grants can be prepared before the switch (Yoda admins, D4).
    await ok(boss, 'POST', '/hr/grants', { personId: hr.id, grant: 'hr_admin' }, 201)
    for (const url of ['/hr/staff', '/hr/team', '/hr/units', '/hr/export', '/hr/audit', '/hr/me/audit', '/hr/me/export']) expect((await call(hr, 'GET', url)).statusCode, url).toBe(404)
    // Only a Yoda administrator turns it on.
    expect((await call(hr, 'PUT', '/admin/staff-module', { enabled: true })).statusCode).toBe(403)
    await ok(boss, 'PUT', '/admin/staff-module', { enabled: true })
    expect((await ok<UiConfig>(nurse, 'GET', '/ui-config')).staffModule).toBe(true)
    expect(await ok<{ enabled: boolean }>(boss, 'GET', '/admin/staff-module')).toEqual({ enabled: true })
    const log = await ok<HrAuditEntry[]>(hr, 'GET', '/hr/audit')
    expect(log.map((l) => l.action)).toEqual(expect.arrayContaining(['module', 'grant']))
  })

  it('a requester gets 404 on every HR route and cannot be granted or enrolled', async () => {
    await setUp()
    for (const url of ['/hr/me', '/hr/me/audit', '/hr/me/export', '/hr/staff', `/hr/staff/${ids.dev}`, '/hr/team', '/hr/units', '/hr/export', '/hr/audit']) expect((await call(nurse, 'GET', url)).statusCode, url).toBe(404)
    expect((await call(nurse, 'GET', '/hr/grants')).statusCode).toBe(403)
    expect((await call(hr, 'POST', '/hr/grants', { personId: nurse.id, grant: 'hr_viewer' })).json()).toMatchObject({ error: 'not_staff' })
    expect((await call(hr, 'POST', '/hr/staff', { employeeId: '000999', name: 'nurse', personId: nurse.id })).json()).toMatchObject({ error: 'not_staff' })
  })

  it('a Yoda administrator without an HR grant sees no HR data, but may hand out HR grants (audited)', async () => {
    await setUp()
    for (const url of ['/hr/staff', `/hr/staff/${ids.dev}`, '/hr/export', '/hr/audit', '/hr/units', '/hr/unlinked']) expect((await call(boss, 'GET', url)).statusCode, url).toBe(404)
    expect((await call(boss, 'POST', '/hr/staff', { employeeId: '000777', name: 'x' })).statusCode).toBe(404)
    const grants = await ok<HrGrant[]>(boss, 'GET', '/hr/grants')
    expect(grants.map((g) => [g.personName, g.grant])).toEqual(expect.arrayContaining([['ปรียา บุคคล', 'hr_admin'], ['ธนา บริการ', 'hr_viewer']]))
    // With a record of their own the answer is 403: they are enrolled, just not an HR reader.
    await ok(hr, 'POST', '/hr/staff', { employeeId: '000001', name: 'boss', personId: boss.id }, 201)
    expect((await call(boss, 'GET', '/hr/staff')).statusCode).toBe(403)
    expect((await call(boss, 'GET', `/hr/staff/${ids.dev}`)).statusCode).toBe(404)
  })

  it('every staff member reads their own record and who read or changed it; nobody else’s', async () => {
    await setUp()
    const me = await ok<HrMe>(dev, 'GET', '/hr/me')
    expect(me).toMatchObject({ module: true, enrolled: true, isSupervisor: false, grants: [], hrAdmins: [] })
    expect(me.profile).toMatchObject({ employeeId: '000587', name: 'สมใจ ทดสอบ', username: 'dev', unit: { code: 'DEV' }, supervisor: { name: 'กมล วิชาการ', employeeId: '000412' } })
    const own = await ok<StaffDetail>(dev, 'GET', `/hr/staff/${ids.dev}`)
    expect(own.lines).toHaveLength(1)
    // Someone else's record: 404 (its existence is not told); the directory: 403.
    expect((await call(dev, 'GET', `/hr/staff/${ids.other}`)).statusCode).toBe(404)
    expect((await call(dev, 'GET', `/hr/staff/${ids.sup}`)).statusCode).toBe(404)
    expect((await call(dev, 'GET', '/hr/staff')).statusCode).toBe(403)
    expect((await call(dev, 'GET', '/hr/export')).statusCode).toBe(403)
    expect((await call(dev, 'GET', '/hr/audit')).statusCode).toBe(403)
    expect((await call(dev, 'PATCH', `/hr/staff/${ids.dev}`, { version: own.version, position: 'CEO' })).statusCode).toBe(403)
    // The HR admin's create and the line are in the person's own audit; their own reads are not.
    const log = await ok<MyHrAuditEntry[]>(dev, 'GET', '/hr/me/audit')
    expect(log.map((l) => [l.actorName, l.action])).toEqual(expect.arrayContaining([['ปรียา บุคคล', 'create'], ['ปรียา บุคคล', 'line_add']]))
    expect(log.some((l) => l.actorName === 'สมใจ ทดสอบ')).toBe(false)
    // Export my data.
    const res = await call(dev, 'GET', '/hr/me/export')
    expect(res.headers['content-disposition']).toContain('my-staff-data.json')
    const data = res.json() as { staffRecord: StaffDetail; auditOfMyData: unknown[]; account: { username: string } }
    expect(data.account.username).toBe('dev')
    expect(data.staffRecord.employeeId).toBe('000587')
    expect(data.auditOfMyData.length).toBeGreaterThan(0)
  })

  it('a supervisor reads their current direct reports only, without an audit row per view; exports are audited', async () => {
    await setUp()
    expect((await ok<HrMe>(sup, 'GET', '/hr/me')).isSupervisor).toBe(true)
    const team = await ok<TeamMember[]>(sup, 'GET', '/hr/team')
    expect(team.map((m) => [m.name, m.employeeId, m.since])).toEqual([['สมใจ ทดสอบ', '000587', addDays(today(), -30)]])
    const before = (await testDb()).select().from(hrAudit)
    const n0 = (await before).length
    await ok(sup, 'GET', `/hr/staff/${ids.dev}`)
    expect((await (await testDb()).select().from(hrAudit)).length).toBe(n0)
    expect((await call(sup, 'GET', `/hr/staff/${ids.other}`)).statusCode).toBe(404)
    expect((await call(sup, 'GET', '/hr/staff')).statusCode).toBe(403)
    const csv = await call(sup, 'GET', '/hr/team/export')
    expect(csv.body).toContain('000587')
    expect((await ok<MyHrAuditEntry[]>(dev, 'GET', '/hr/me/audit')).some((l) => l.actorName === 'กมล วิชาการ' && l.action === 'export')).toBe(true)
    // dev's own team is empty.
    expect(await ok<TeamMember[]>(dev, 'GET', '/hr/team')).toEqual([])
  })

  it('supervisor scope follows the dates: a line that ended, starts later or was revoked gives no access', async () => {
    await setUp()
    // A new supervisor from tomorrow: today sup still leads dev.
    await ok(hr, 'POST', `/hr/staff/${ids.dev}/supervisor`, { supervisorId: ids.other, validFrom: addDays(today(), 1), reason: 'ย้ายทีม' })
    expect((await ok<TeamMember[]>(sup, 'GET', '/hr/team')).length).toBe(1)
    expect(await ok<TeamMember[]>(other, 'GET', '/hr/team')).toEqual([])
    expect((await call(other, 'GET', `/hr/staff/${ids.dev}`)).statusCode).toBe(404)
    // Revoke the future line, then end sup's line yesterday: nobody leads dev today.
    const lines = (await ok<StaffDetail>(hr, 'GET', `/hr/staff/${ids.dev}`)).lines
    const future = lines.find((l) => l.supervisor.staffId === ids.other)!
    await ok(hr, 'POST', `/hr/lines/${future.id}/revoke`, { reason: 'บันทึกผิด' })
    await ok(hr, 'POST', `/hr/staff/${ids.dev}/supervisor`, { supervisorId: null, validFrom: today(), reason: 'สิ้นสุด' })
    expect(await ok<TeamMember[]>(sup, 'GET', '/hr/team')).toEqual([])
    expect((await call(sup, 'GET', `/hr/staff/${ids.dev}`)).statusCode).toBe(404)
    expect((await ok<HrMe>(sup, 'GET', '/hr/me')).isSupervisor).toBe(false)
    const [ended] = await (await testDb()).select().from(reportingLines).where(and(eq(reportingLines.staffId, ids.dev!), eq(reportingLines.supervisorId, ids.sup!)))
    expect(ended!.validTo).toBe(addDays(today(), -1))
  })

  it('an HR viewer reads the whole directory (each read audited) and writes nothing', async () => {
    await setUp()
    const list = await ok<StaffProfile[]>(viewer, 'GET', '/hr/staff')
    expect(list.map((p) => p.employeeId).sort()).toEqual(['000233', '000355', '000412', '000587', '000611'])
    expect(list.find((p) => p.employeeId === '000233')!.grants).toEqual(['hr_admin'])
    await ok(viewer, 'GET', `/hr/staff/${ids.dev}`)
    const seen = await ok<MyHrAuditEntry[]>(dev, 'GET', '/hr/me/audit')
    expect(seen.filter((l) => l.actorName === 'ธนา บริการ').map((l) => l.action).sort()).toEqual(['view', 'view_list'])
    // The viewer's own record is not audited as a read of someone else.
    const rows = await (await testDb()).select().from(hrAudit).where(eq(hrAudit.subjectStaffId, ids.viewer!))
    expect(rows.some((r) => r.action === 'view_list')).toBe(false)
    expect((await call(viewer, 'GET', '/hr/export')).statusCode).toBe(200)
    expect((await call(viewer, 'GET', '/hr/unlinked')).statusCode).toBe(200)
    for (const [m, url, body] of [
      ['POST', '/hr/staff', { employeeId: '000888', name: 'x' }],
      ['PATCH', `/hr/staff/${ids.dev}`, { version: 1, position: 'x' }],
      ['POST', `/hr/staff/${ids.dev}/supervisor`, { supervisorId: null, validFrom: today() }],
      ['POST', '/hr/units', { code: 'X', nameTh: 'x' }],
      ['POST', '/hr/grants', { personId: dev.id, grant: 'hr_viewer' }],
      ['POST', '/hr/import', { csv: 'employee_id\n1', dryRun: true }],
    ] as const) expect((await call(viewer, m, url, body)).statusCode, url).toBe(403)
    expect((await call(viewer, 'GET', '/hr/audit')).statusCode).toBe(403)
  })

  it('an HR admin manages records: duplicates, stale versions, cycles and overlaps are refused; leaving ends the lines', async () => {
    await setUp()
    expect((await call(hr, 'POST', '/hr/staff', { employeeId: '000587', name: 'ซ้ำ' })).json()).toMatchObject({ error: 'invalid_state', reason: 'employee_id_taken' })
    expect((await call(hr, 'POST', '/hr/staff', { employeeId: 'bad id!', name: 'x' })).statusCode).toBe(400)
    expect((await call(hr, 'POST', '/hr/staff', { employeeId: '000999', name: 'x', personId: dev.id })).json()).toMatchObject({ reason: 'person_linked' })
    const d = await ok<StaffDetail>(hr, 'GET', `/hr/staff/${ids.dev}`)
    const changed = await ok<StaffDetail>(hr, 'PATCH', `/hr/staff/${ids.dev}`, { version: d.version, position: 'นักวิชาการคอมพิวเตอร์ชำนาญการ', reason: 'เลื่อนตำแหน่ง' })
    expect(changed.version).toBe(d.version + 1)
    expect((await call(hr, 'PATCH', `/hr/staff/${ids.dev}`, { version: d.version, position: 'x' })).json()).toMatchObject({ error: 'version_conflict', version: changed.version })
    // Cycle: sup → dev while dev → sup.
    expect((await call(hr, 'POST', `/hr/staff/${ids.sup}/supervisor`, { supervisorId: ids.dev, validFrom: today() })).json()).toMatchObject({ reason: 'line_cycle' })
    expect((await call(hr, 'POST', `/hr/staff/${ids.dev}/supervisor`, { supervisorId: ids.dev, validFrom: today() })).json()).toMatchObject({ reason: 'line_self' })
    // Overlap: a line from next week exists, a change from tomorrow is refused.
    await ok(hr, 'POST', `/hr/staff/${ids.other}/supervisor`, { supervisorId: ids.sup, validFrom: addDays(today(), 7) })
    expect((await call(hr, 'POST', `/hr/staff/${ids.other}/supervisor`, { supervisorId: ids.hr, validFrom: addDays(today(), 1) })).json()).toMatchObject({ reason: 'line_overlap' })
    // sup leaves today: their line over dev ends today, the future one over other is revoked.
    const s = await ok<StaffDetail>(hr, 'GET', `/hr/staff/${ids.sup}`)
    expect((await call(hr, 'PATCH', `/hr/staff/${ids.sup}`, { version: s.version, employment: 'left' })).json()).toMatchObject({ reason: 'left_on_required' })
    await ok(hr, 'PATCH', `/hr/staff/${ids.sup}`, { version: s.version, employment: 'left', leftOn: today(), reason: 'ลาออก' })
    const devLines = (await ok<StaffDetail>(hr, 'GET', `/hr/staff/${ids.dev}`)).lines
    expect(devLines[0]).toMatchObject({ validTo: today() })
    expect((await ok<StaffDetail>(hr, 'GET', `/hr/staff/${ids.other}`)).lines[0]!.revokedAt).not.toBeNull()
    expect((await call(hr, 'POST', `/hr/staff/${ids.dev}/supervisor`, { supervisorId: ids.sup, validFrom: addDays(today(), 1) })).json()).toMatchObject({ reason: 'supervisor_left' })
  })

  it('the last HR admin cannot be revoked; Yoda admins and HR admins hand out and take back grants', async () => {
    await setUp()
    const grants = await ok<HrGrant[]>(hr, 'GET', '/hr/grants')
    const hrAdmin = grants.find((g) => g.grant === 'hr_admin')!
    expect((await call(boss, 'DELETE', `/hr/grants/${hrAdmin.id}`)).json()).toMatchObject({ error: 'last_admin', reason: 'hr_admin' })
    await ok(hr, 'POST', '/hr/grants', { personId: sup.id, grant: 'hr_admin' }, 201)
    await ok(boss, 'DELETE', `/hr/grants/${hrAdmin.id}`, undefined, 204)
    expect((await call(hr, 'GET', '/hr/audit')).statusCode).toBe(403)
    expect((await ok<HrMe>(hr, 'GET', '/hr/me')).grants).toEqual([])
    // A staff member without a grant cannot hand one out.
    expect((await call(dev, 'POST', '/hr/grants', { personId: dev.id, grant: 'hr_admin' })).statusCode).toBe(403)
    expect((await call(dev, 'GET', '/hr/grants')).statusCode).toBe(403)
  })

  it('not enrolled: the notice names the HR admins; the directory claim links the record on sign-in (audited)', async () => {
    await setUp()
    expect(await ok<HrMe>(newbie, 'GET', '/hr/me')).toMatchObject({ module: true, enrolled: false, profile: null, hrAdmins: ['ปรียา บุคคล'] })
    expect((await call(newbie, 'GET', '/hr/team')).statusCode).toBe(404)
    expect((await call(newbie, 'GET', `/hr/staff/${ids.dev}`)).statusCode).toBe(404)
    expect((await ok<{ personId: string }[]>(hr, 'GET', '/hr/unlinked')).map((u) => u.personId)).toEqual(expect.arrayContaining([newbie.id]))
    // HR imports a record that is not linked yet; the person signs in with the directory's employee_id claim.
    await ok(hr, 'POST', '/hr/staff', { employeeId: '000701', name: 'ปกรณ์ เครือข่าย' }, 201)
    const token = await signToken({ sub: 'sub-pakorn', preferred_username: 'pakorn', name: 'ปกรณ์ เครือข่าย', groups: ['/it-dev'], employee_id: '000701' })
    const pakorn: Who = { token, id: (await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })).json().id }
    const me = await ok<HrMe>(pakorn, 'GET', '/hr/me')
    expect(me).toMatchObject({ enrolled: true, profile: { employeeId: '000701', username: 'pakorn' } })
    expect((await ok<MyHrAuditEntry[]>(pakorn, 'GET', '/hr/me/audit')).some((l) => l.action === 'link' && l.actorName === null)).toBe(true)
    // A claim naming a record already linked to someone else links nothing.
    const t2 = await signToken({ sub: 'sub-imposter', preferred_username: 'imposter', groups: ['/it-dev'], employee_id: '000587' })
    const imp: Who = { token: t2, id: (await app.inject({ url: '/me', headers: { authorization: `Bearer ${t2}` } })).json().id }
    expect((await ok<HrMe>(imp, 'GET', '/hr/me')).enrolled).toBe(false)
  })

  it('CSV: export protects formulas; the import checks first, writes all or nothing, and repeats safely', async () => {
    await setUp()
    await ok(hr, 'PATCH', `/hr/staff/${ids.other}`, { version: 1, position: '=HYPERLINK("x")' })
    const exported = (await call(hr, 'GET', '/hr/export')).body
    expect(exported.split('\r\n')[0]).toBe('﻿employee_id,display_name,username,position,unit_code,unit_name,supervisor_employee_id,supervisor_from,employment,left_on')
    expect(exported).toContain(`"'=HYPERLINK(""x"")"`)
    expect(exported).toContain('000587,สมใจ ทดสอบ,dev,นักวิชาการคอมพิวเตอร์,DEV,งานพัฒนาระบบ,000412')
    // The export, imported again as it is, changes nothing.
    const same = await ok<StaffImportResult>(hr, 'POST', '/hr/import', { csv: exported, dryRun: true })
    expect(same.counts).toMatchObject({ create: 0, update: 0, error: 0, unchanged: 5 })

    const csv = [
      'employee_id,display_name,username,position,unit_code,unit_name,supervisor_employee_id,supervisor_from',
      `000701,ปกรณ์ เครือข่าย,,เจ้าพนักงานเครื่องคอมพิวเตอร์,INFRA,งานโครงสร้างพื้นฐาน,000802,${today()}`,
      '000802,วรา ระบบดี,newbie,หัวหน้างานโครงสร้างพื้นฐาน,INFRA,,000412,',
      '000587,,,นักวิชาการคอมพิวเตอร์ชำนาญการ,,,,',
      '00045,ผิด,,,,,009999,',
      '000802,ซ้ำ,,,,,,',
    ].join('\n')
    const dry = await ok<StaffImportResult>(hr, 'POST', '/hr/import', { csv, dryRun: true })
    expect(dry.counts).toMatchObject({ create: 1, update: 1, error: 3, newUnits: 1 })
    expect(dry.rows.find((r) => r.line === 5)!.errors).toEqual([{ code: 'unknown_supervisor', value: '009999' }])
    expect(dry.rows.find((r) => r.line === 3)!.errors.map((e) => e.code)).toContain('duplicate')
    expect(dry.rows.find((r) => r.line === 4)!.changes).toEqual([{ field: 'position', before: 'นักวิชาการคอมพิวเตอร์', after: 'นักวิชาการคอมพิวเตอร์ชำนาญการ' }])
    // Apply with errors: nothing written.
    const refused = await ok<StaffImportResult>(hr, 'POST', '/hr/import', { csv, dryRun: false })
    expect(refused.applied).toBe(false)
    expect((await ok<StaffProfile[]>(hr, 'GET', '/hr/staff')).length).toBe(5)

    const fixed = csv.split('\n').slice(0, 4).join('\n')
    const commandId = '6f1d6c4e-3a51-4c7a-9d0e-0c1c3f7a2b11'
    const applied = await ok<StaffImportResult>(hr, 'POST', '/hr/import', { csv: fixed, dryRun: false, commandId })
    expect(applied).toMatchObject({ applied: true, counts: { create: 2, update: 1, error: 0, newUnits: 1 }, newUnits: ['INFRA'] })
    const list = await ok<StaffProfile[]>(hr, 'GET', '/hr/staff')
    expect(list.find((p) => p.employeeId === '000701')).toMatchObject({ unit: { code: 'INFRA' }, supervisor: { employeeId: '000802' }, personId: null })
    expect(list.find((p) => p.employeeId === '000802')).toMatchObject({ personId: newbie.id, supervisor: { employeeId: '000412' } })
    // The same command again returns the first result and writes nothing; the same file again changes nothing.
    const again = await ok<StaffImportResult>(hr, 'POST', '/hr/import', { csv: fixed, dryRun: false, commandId })
    expect(again).toEqual(applied)
    expect((await ok<StaffImportResult>(hr, 'POST', '/hr/import', { csv: fixed, dryRun: true })).counts).toMatchObject({ create: 0, update: 0, unchanged: 3 })
    expect((await ok<HrMe>(newbie, 'GET', '/hr/me')).enrolled).toBe(true)
    // Bad files.
    expect((await ok<StaffImportResult>(hr, 'POST', '/hr/import', { csv: 'name,salary\nx,1', dryRun: true })).fileError).toBe('bad_header')
    expect((await ok<StaffImportResult>(hr, 'POST', '/hr/import', { csv: '', dryRun: true })).fileError).toBe('empty')
  })

  it('units: HR admins create and close them; a parent cycle is refused', async () => {
    await setUp()
    const child = await ok<OrgUnit>(hr, 'POST', '/hr/units', { code: 'DEV-WEB', nameTh: 'เว็บ', parentId: ids.unit }, 201)
    expect((await call(hr, 'PATCH', `/hr/units/${ids.unit}`, { parentId: child.id })).json()).toMatchObject({ reason: 'unit_cycle' })
    expect((await call(hr, 'POST', '/hr/units', { code: 'DEV', nameTh: 'ซ้ำ' })).json()).toMatchObject({ reason: 'unit_code_taken' })
    expect(await ok<OrgUnit>(hr, 'PATCH', `/hr/units/${child.id}`, { activeTo: today() })).toMatchObject({ activeTo: today() })
    expect((await call(dev, 'GET', '/hr/units')).statusCode).toBe(403)
  })
})
