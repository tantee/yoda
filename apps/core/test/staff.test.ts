import type { HrAuditEntry, HrGrant, HrMe, MyHrAuditEntry, OrgUnit, StaffDetail, StaffImportResult, StaffProfile, TeamMember, UiConfig } from '@yoda/shared'
import { and, eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hrAudit, hrGrants, notifications, people, reportingLines, staffProfiles } from '../src/db/schema.js'
import { bangkokDate } from '../src/status/health.js'
import { addDays } from '../src/timesheet/service.js'
import { notifyIfBootstrapReopens } from '../src/staff/service.js'
import { dbDirectoryState } from '../src/keycloak/directory-state.js'
import { runWork } from '../src/work/context.js'
import { resetDb, testDb, linkOwnRecord } from './helpers.js'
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
    const p = await ok<StaffDetail>(hr, 'POST', '/hr/staff', { employeeId: emp, name: key, position, unitId: unit.id, ...(who !== hr && { personId: who.id }) }, 201)
    if (who === hr) await linkOwnRecord(p.id, hr.id)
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
    // The first HR admin can be named before the switch (the bootstrap, D4).
    expect(await ok(boss, 'GET', '/admin/staff-module')).toEqual({ enabled: false, hrAdminExists: false, keycloakWarnings: [] })
    await ok(boss, 'POST', '/hr/grants', { personId: hr.id, grant: 'hr_admin' }, 201)
    for (const url of ['/hr/staff', '/hr/team', '/hr/units', '/hr/export', '/hr/audit', '/hr/me/audit', '/hr/me/export']) expect((await call(hr, 'GET', url)).statusCode, url).toBe(404)
    // Only a Yoda administrator turns it on.
    expect((await call(hr, 'PUT', '/admin/staff-module', { enabled: true })).statusCode).toBe(403)
    await ok(boss, 'PUT', '/admin/staff-module', { enabled: true })
    expect((await ok<UiConfig>(nurse, 'GET', '/ui-config')).staffModule).toBe(true)
    expect(await ok<{ enabled: boolean }>(boss, 'GET', '/admin/staff-module')).toEqual({ enabled: true, hrAdminExists: true, keycloakWarnings: [] })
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

  it('a Yoda administrator without an HR grant sees no HR data, the grant list included, and grants nothing once an HR admin exists', async () => {
    await setUp()
    for (const url of ['/hr/staff', `/hr/staff/${ids.dev}`, '/hr/export', '/hr/audit', '/hr/units', '/hr/unlinked']) expect((await call(boss, 'GET', url)).statusCode, url).toBe(404)
    expect((await call(boss, 'POST', '/hr/staff', { employeeId: '000777', name: 'x' })).statusCode).toBe(404)
    expect((await call(boss, 'GET', '/hr/grants')).statusCode).toBe(403)
    const hrAdmin = (await ok<HrGrant[]>(hr, 'GET', '/hr/grants')).find((g) => g.grant === 'hr_admin')!
    expect((await call(boss, 'POST', '/hr/grants', { personId: boss.id, grant: 'hr_admin' })).statusCode).toBe(403)
    expect((await call(boss, 'POST', '/hr/grants', { personId: dev.id, grant: 'hr_viewer' })).statusCode).toBe(403)
    expect((await call(boss, 'DELETE', `/hr/grants/${hrAdmin.id}`)).statusCode).toBe(403)
    expect((await ok<{ hrAdminExists: boolean }>(boss, 'GET', '/admin/staff-module')).hrAdminExists).toBe(true)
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

  it('HR admins hand out and take back grants, never to themselves; the last one stays; every change is told to the HR admins', async () => {
    await setUp()
    const grants = await ok<HrGrant[]>(hr, 'GET', '/hr/grants')
    const hrAdmin = grants.find((g) => g.grant === 'hr_admin')!
    expect((await call(hr, 'DELETE', `/hr/grants/${hrAdmin.id}`)).json()).toMatchObject({ error: 'last_admin', reason: 'hr_admin' })
    expect((await call(hr, 'POST', '/hr/grants', { personId: hr.id, grant: 'hr_viewer' })).json()).toMatchObject({ error: 'self_grant' })
    await ok(hr, 'POST', '/hr/grants', { personId: sup.id, grant: 'hr_admin' }, 201)
    // The new HR admin takes the first one's grant away: both were told of the grant, the one left of the revoke.
    await ok(sup, 'DELETE', `/hr/grants/${hrAdmin.id}`, undefined, 204)
    const told = async (who: Who) => (await (await testDb()).select().from(notifications).where(eq(notifications.personId, who.id))).map((n) => n.title)
    expect(await told(hr)).toEqual(expect.arrayContaining([expect.stringContaining('ให้สิทธิ์ ผู้อ่านทะเบียนบุคลากร แก่ ธนา บริการ'), expect.stringContaining('แก่ กมล วิชาการ')]))
    expect(await told(sup)).toEqual(expect.arrayContaining([expect.stringContaining('แก่ กมล วิชาการ'), expect.stringContaining('ถอนสิทธิ์ ผู้ดูแลข้อมูลบุคลากร ของ ปรียา บุคคล')]))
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
    // The dry run showed dev's current position: that read is audited (L2).
    expect((await ok<MyHrAuditEntry[]>(dev, 'GET', '/hr/me/audit')).some((l) => l.action === 'view_list' && l.actorName === 'ปรียา บุคคล')).toBe(true)
    // Line checks in the dry run (L7): sup → dev while dev → sup; other already has a line from next week.
    await ok(hr, 'POST', `/hr/staff/${ids.other}/supervisor`, { supervisorId: ids.hr, validFrom: addDays(today(), 7) })
    const lines = await ok<StaffImportResult>(hr, 'POST', '/hr/import', {
      csv: ['employee_id,supervisor_employee_id,supervisor_from', '000412,000587,', `000611,000412,${today()}`, '000233,000611,'].join('\n'),
      dryRun: true,
    })
    expect(lines.rows.map((r) => r.errors.map((e) => e.code))).toEqual([['line_cycle'], ['line_overlap'], []])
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
    // The id is bound to who sent it and to the file (L3).
    expect((await call(hr, 'POST', '/hr/import', { csv: `${fixed}
`, dryRun: false, commandId })).json()).toMatchObject({ error: 'command_mismatch' })
    await ok(hr, 'POST', '/hr/grants', { personId: sup.id, grant: 'hr_admin' }, 201)
    expect((await call(sup, 'POST', '/hr/import', { csv: fixed, dryRun: false, commandId })).json()).toMatchObject({ error: 'command_mismatch' })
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
  it('bootstrap: with no HR admin a Yoda admin names the first one, themselves included, and only an HR admin', async () => {
    const boss2 = await login(app, 'boss2')
    await (await testDb()).update(people).set({ isAdmin: true }).where(eq(people.id, boss2.id))
    await ok(boss, 'PUT', '/admin/staff-module', { enabled: true })
    expect((await call(boss, 'POST', '/hr/grants', { personId: dev.id, grant: 'hr_viewer' })).json()).toMatchObject({ error: 'bootstrap_hr_admin_only' })
    expect((await call(boss, 'GET', '/hr/grants')).statusCode).toBe(403)
    await ok(boss, 'POST', '/hr/grants', { personId: boss.id, grant: 'hr_admin' }, 201)
    // Now an HR admin: grants others, never themselves.
    expect((await call(boss, 'POST', '/hr/grants', { personId: boss.id, grant: 'hr_viewer' })).json()).toMatchObject({ error: 'self_grant' })
    await ok(boss, 'POST', '/hr/grants', { personId: hr.id, grant: 'hr_admin' }, 201)
    const [first] = await (await testDb()).select().from(hrAudit).where(eq(hrAudit.action, 'grant'))
    expect(first!.after).toMatchObject({ grant: 'hr_admin', bootstrap: true })
    // The other Yoda admins hear of the bootstrap grant (N6); the one who made it does not need to.
    const told = async (who: Who) => (await (await testDb()).select().from(notifications).where(eq(notifications.personId, who.id))).map((n) => n.title)
    expect(await told(boss2)).toContain('ตั้งผู้ดูแลข้อมูลบุคลากรคนแรก: boss')
    expect((await told(boss)).some((t) => t.startsWith('ตั้งผู้ดูแลข้อมูลบุคลากรคนแรก'))).toBe(false)
    // Another Yoda admin cannot step in any more.
    expect((await call(boss2, 'POST', '/hr/grants', { personId: boss2.id, grant: 'hr_admin' })).statusCode).toBe(403)
  })

  it('claim links are marked and told to the HR admins; a record that leads people waits for an HR admin', async () => {
    await setUp()
    await ok(hr, 'POST', '/hr/staff', { employeeId: '000701', name: 'ปกรณ์ เครือข่าย' }, 201)
    const lead = await ok<StaffDetail>(hr, 'POST', '/hr/staff', { employeeId: '000800', name: 'หัวหน้าใหม่' }, 201)
    await ok(hr, 'POST', `/hr/staff/${ids.other}/supervisor`, { supervisorId: lead.id, validFrom: addDays(today(), -1) })
    const signIn = async (sub: string, employeeId: string): Promise<Who> => {
      const token = await signToken({ sub, preferred_username: sub, name: sub, groups: ['/it-dev'], employee_id: employeeId })
      return { token, id: (await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })).json().id }
    }
    const pakorn = await signIn('pakorn', '000701')
    expect((await ok<HrMe>(pakorn, 'GET', '/hr/me')).profile).toMatchObject({ employeeId: '000701', linkSource: 'claim', pendingLink: null })
    // The claim on a record with a direct report links nothing yet.
    const claimer = await signIn('claimer', '000800')
    expect((await ok<HrMe>(claimer, 'GET', '/hr/me')).enrolled).toBe(false)
    const held = await ok<StaffDetail>(hr, 'GET', `/hr/staff/${lead.id}`)
    expect(held).toMatchObject({ personId: null, pendingLink: { personId: claimer.id, username: 'claimer' } })
    expect((await call(claimer, 'GET', `/hr/staff/${ids.other}`)).statusCode).toBe(404)
    // Who waits is for HR admins only (N4): a viewer sees no claimant.
    expect((await ok<StaffDetail>(viewer, 'GET', `/hr/staff/${lead.id}`)).pendingLink).toBeNull()
    expect((await ok<StaffProfile[]>(viewer, 'GET', '/hr/staff')).every((p) => p.pendingLink === null)).toBe(true)
    expect((await ok<StaffProfile[]>(hr, 'GET', '/hr/staff')).find((p) => p.id === lead.id)!.pendingLink).toMatchObject({ username: 'claimer' })
    // A line that starts later holds the claim too (N2).
    const later = await ok<StaffDetail>(hr, 'POST', '/hr/staff', { employeeId: '000802', name: 'หัวหน้าเดือนหน้า' }, 201)
    await ok(hr, 'POST', `/hr/staff/${ids.hr}/supervisor`, { supervisorId: later.id, validFrom: addDays(today(), 30) })
    const c3 = await signIn('c3', '000802')
    expect((await ok<HrMe>(c3, 'GET', '/hr/me')).enrolled).toBe(false)
    expect((await ok<StaffDetail>(hr, 'GET', `/hr/staff/${later.id}`)).pendingLink).toMatchObject({ username: 'c3' })
    const titles = (await (await testDb()).select().from(notifications).where(eq(notifications.personId, hr.id))).map((n) => n.title)
    expect(titles).toEqual(expect.arrayContaining([expect.stringContaining('ผูกบัญชีจากรหัสพนักงาน: pakorn'), expect.stringContaining('รอยืนยันการผูกบัญชี: claimer')]))
    // A viewer cannot decide; an HR admin approves (a stale version is refused).
    expect((await call(viewer, 'POST', `/hr/staff/${lead.id}/pending-link`, { approve: true, version: held.version })).statusCode).toBe(403)
    expect((await call(hr, 'POST', `/hr/staff/${lead.id}/pending-link`, { approve: true, version: held.version - 1 })).json()).toMatchObject({ error: 'version_conflict' })
    expect(await ok<StaffDetail>(hr, 'POST', `/hr/staff/${lead.id}/pending-link`, { approve: true, version: held.version, reason: 'ตรวจแล้ว' })).toMatchObject({ personId: claimer.id, linkSource: 'hr', pendingLink: null })
    expect((await ok<TeamMember[]>(claimer, 'GET', '/hr/team')).map((m) => m.employeeId)).toEqual(['000611'])
    // Rejecting: the claim is dropped, and the same sign-in does not hold it again until the record is free of reports.
    const lead2 = await ok<StaffDetail>(hr, 'POST', '/hr/staff', { employeeId: '000801', name: 'หัวหน้าสอง' }, 201)
    await ok(hr, 'POST', `/hr/staff/${ids.dev}/supervisor`, { supervisorId: lead2.id, validFrom: today() })
    const c2 = await signIn('c2', '000801')
    await ok(c2, 'GET', '/hr/me')
    const h2 = await ok<StaffDetail>(hr, 'GET', `/hr/staff/${lead2.id}`)
    expect(await ok<StaffDetail>(hr, 'POST', `/hr/staff/${lead2.id}/pending-link`, { approve: false, version: h2.version })).toMatchObject({ personId: null, pendingLink: null })
    expect((await call(hr, 'POST', `/hr/staff/${lead2.id}/pending-link`, { approve: true, version: h2.version + 1 })).json()).toMatchObject({ reason: 'no_pending_link' })
    const actions = (await ok<HrAuditEntry[]>(hr, 'GET', `/hr/audit?staffId=${lead2.id}`)).map((e) => e.action)
    expect(actions).toEqual(expect.arrayContaining(['link_hold', 'link_reject']))
  })

  it('after a change of the directory employee-ID source, every claim waits for an HR admin until one resumes links (1.88.0, M2)', async () => {
    await setUp()
    await ok(hr, 'POST', '/hr/staff', { employeeId: '000702', name: 'ใหม่ ผูกรอ' }, 201)
    expect(await ok(viewer, 'GET', '/hr/claim-links')).toEqual({ held: null })
    await dbDirectoryState(app.deps).holdClaimLinks({ from: '', to: 'employeeID', host: 'ldaps://dc01.example.org:636', links: 0 }, { personId: null, label: 'admin-placeholder', source: 'ui' })
    expect((await ok<{ held: unknown }>(viewer, 'GET', '/hr/claim-links')).held).toMatchObject({ to: 'employeeID', host: 'ldaps://dc01.example.org:636' })
    const titles = (await (await testDb()).select().from(notifications).where(eq(notifications.personId, hr.id))).map((n) => n.title)
    expect(titles).toContain('แหล่งรหัสพนักงานจากไดเรกทอรีเปลี่ยน: พักการผูกบัญชีอัตโนมัติ')
    const token = await signToken({ sub: 'newcomer', preferred_username: 'newcomer', name: 'newcomer', groups: ['/it-dev'], employee_id: '000702' })
    const newcomer: Who = { token, id: (await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })).json().id }
    // Not linked: held for an HR admin, as for a record that leads people.
    expect((await ok<HrMe>(newcomer, 'GET', '/hr/me')).enrolled).toBe(false)
    const rec = (await ok<StaffProfile[]>(hr, 'GET', '/hr/staff')).find((p) => p.employeeId === '000702')!
    expect(rec.pendingLink).toMatchObject({ username: 'newcomer' })
    // A viewer cannot resume, nor a system admin who is not an HR admin; an HR admin does, audited.
    expect((await call(viewer, 'POST', '/hr/claim-links/resume', { reason: 'x' })).statusCode).toBe(403)
    expect([403, 404]).toContain((await call(boss, 'POST', '/hr/claim-links/resume', { reason: 'x' })).statusCode)
    expect(await ok(hr, 'POST', '/hr/claim-links/resume', { reason: 'ตรวจแหล่งรหัสพนักงานแล้ว' })).toEqual({ held: null })
    expect((await call(hr, 'POST', '/hr/claim-links/resume', {})).json()).toMatchObject({ reason: 'not_held' })
    const actions = (await (await testDb()).select().from(hrAudit)).map((r) => r.action)
    expect(actions).toEqual(expect.arrayContaining(['claim_links_hold', 'claim_links_resume', 'link_hold']))
  })

  it('hr_audit is append-only: UPDATE, DELETE and TRUNCATE are refused, with no setting to escape; an account it names cannot be deleted', async () => {
    await setUp()
    const db = await testDb()
    const n = (await db.select().from(hrAudit)).length
    await expect(db.update(hrAudit).set({ reason: 'x' })).rejects.toThrow()
    await expect(db.update(hrAudit).set({ actorId: null })).rejects.toThrow()
    await expect(db.delete(hrAudit)).rejects.toThrow()
    await expect(db.execute(sql`truncate hr_audit`)).rejects.toThrow()
    // The old maintenance setting is no escape any more (N3).
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('yoda.hr_audit_maintenance', 'on', true)`)
        await tx.execute(sql`truncate hr_audit`)
      }),
    ).rejects.toThrow()
    // Deleting an account the history names is refused, not nulled out.
    await db.delete(hrGrants).where(eq(hrGrants.personId, viewer.id))
    await db.update(staffProfiles).set({ personId: null }).where(eq(staffProfiles.personId, viewer.id))
    await expect(db.delete(people).where(eq(people.id, viewer.id))).rejects.toThrow()
    const rows = await db.select().from(hrAudit)
    expect(rows.length).toBe(n)
    expect(rows.filter((r) => r.actorId === viewer.id || r.subjectPersonId === viewer.id).length).toBeGreaterThan(0)
  })

  it('the last HR admin can be neither revoked nor marked left (the import row errors); the bootstrap reopening is told to the Yoda admins', async () => {
    await setUp()
    const h = await ok<StaffDetail>(hr, 'GET', `/hr/staff/${ids.hr}`)
    expect((await call(hr, 'PATCH', `/hr/staff/${ids.hr}`, { version: h.version, employment: 'left', leftOn: today() })).json()).toMatchObject({ error: 'last_admin', reason: 'hr_admin' })
    expect((await ok<HrMe>(hr, 'GET', '/hr/me')).grants).toEqual(['hr_admin'])
    const csv = ['employee_id,employment,left_on', `000233,left,${today()}`].join('\n')
    const dry = await ok<StaffImportResult>(hr, 'POST', '/hr/import', { csv, dryRun: true })
    expect(dry.rows[0]!.errors).toEqual([{ code: 'last_hr_admin' }])
    expect((await ok<StaffImportResult>(hr, 'POST', '/hr/import', { csv, dryRun: false })).applied).toBe(false)
    // With a second HR admin, the first one can leave (and loses the role).
    await ok(hr, 'POST', '/hr/grants', { personId: sup.id, grant: 'hr_admin' }, 201)
    expect((await ok<StaffImportResult>(hr, 'POST', '/hr/import', { csv, dryRun: false })).applied).toBe(true)
    expect((await ok<HrMe>(hr, 'GET', '/hr/me')).grants).toEqual([])
    // Should none be left by any path, every Yoda admin is told the bootstrap is open.
    const db = await testDb()
    await db.update(hrGrants).set({ revokedAt: new Date() }).where(eq(hrGrants.personId, sup.id))
    await runWork(app.deps, { id: null, kind: 'system' }, (ctx) => notifyIfBootstrapReopens(ctx, null))
    const titles = (await db.select().from(notifications).where(eq(notifications.personId, boss.id))).map((n) => n.title)
    expect(titles).toContain('ไม่มีผู้ดูแลข้อมูลบุคลากรเหลืออยู่')
  })

  it('a person sees the audit of their record from their link on, not what happened to it before', async () => {
    await setUp()
    const rec = await ok<StaffDetail>(hr, 'POST', '/hr/staff', { employeeId: '000900', name: 'ยังไม่ผูก' }, 201)
    await ok(viewer, 'GET', `/hr/staff/${rec.id}`)
    await ok(hr, 'PATCH', `/hr/staff/${rec.id}`, { version: rec.version, personId: newbie.id })
    const log = await ok<MyHrAuditEntry[]>(newbie, 'GET', '/hr/me/audit')
    expect(log.map((l) => l.action)).toContain('link')
    expect(log.some((l) => l.action === 'view' || l.action === 'create')).toBe(false)
    const data = (await call(newbie, 'GET', '/hr/me/export')).json() as { auditOfMyData: { action: string }[] }
    expect(data.auditOfMyData.some((l) => l.action === 'view' || l.action === 'create')).toBe(false)
    await ok(viewer, 'GET', `/hr/staff/${rec.id}`)
    expect((await ok<MyHrAuditEntry[]>(newbie, 'GET', '/hr/me/audit')).filter((l) => l.action === 'view')).toHaveLength(1)
  })

  it('leaving revokes the HR grants (audited as revokes, told to the HR admins)', async () => {
    await setUp()
    const v = await ok<StaffDetail>(hr, 'GET', `/hr/staff/${ids.viewer}`)
    await ok(hr, 'PATCH', `/hr/staff/${ids.viewer}`, { version: v.version, employment: 'left', leftOn: today(), reason: 'ลาออก' })
    expect((await ok<HrMe>(viewer, 'GET', '/hr/me')).grants).toEqual([])
    expect((await call(viewer, 'GET', '/hr/staff')).statusCode).toBe(403)
    const [revoke] = await (await testDb()).select().from(hrAudit).where(and(eq(hrAudit.action, 'revoke'), eq(hrAudit.subjectPersonId, viewer.id)))
    expect(revoke).toMatchObject({ before: { grant: 'hr_viewer' }, after: { cause: 'left' } })
    expect(revoke!.reason).toContain('left on')
    const titles = (await (await testDb()).select().from(notifications).where(eq(notifications.personId, hr.id))).map((n) => n.title)
    expect(titles).toContain('ถอนสิทธิ์ HR ของ ธนา บริการ (พ้นสภาพ)')
  })

  it('list reads are one audit row naming every record; reads of the audit and the grants are audited too', async () => {
    await setUp()
    const db = await testDb()
    const count = async () => (await db.select().from(hrAudit)).length
    const n0 = await count()
    await ok(viewer, 'GET', '/hr/staff')
    expect(await count()).toBe(n0 + 1)
    const [list] = await db.select().from(hrAudit).where(eq(hrAudit.action, 'view_list'))
    expect(list!.subjectStaffIds.sort()).toEqual([ids.hr, ids.sup, ids.dev, ids.other].sort())
    expect(list!.subjectPersonIds).not.toContain(viewer.id)
    await ok(hr, 'GET', '/hr/audit')
    await ok(hr, 'GET', '/hr/grants')
    const kinds = (await db.select().from(hrAudit).where(eq(hrAudit.action, 'view_list'))).map((r) => r.objectKind)
    expect(kinds).toEqual(expect.arrayContaining(['staff', 'audit', 'grants']))
    const entry = (await ok<HrAuditEntry[]>(hr, 'GET', '/hr/audit')).find((e) => e.action === 'view_list' && e.objectKind === 'staff')!
    expect(entry.subjectCount).toBe(4)
    expect((await ok<MyHrAuditEntry[]>(viewer, 'GET', '/hr/me/audit')).some((l) => l.action === 'view_list')).toBe(true)
  })
})
