import { describe, expect, it } from 'vitest'
import type { HrMe, StaffImportResult, StaffProfile } from '@yoda/shared'
import { forbiddenFor, hrNavOf, navGroupsFor, navItemsFor } from '../app/utils/nav'
import { hrErrorKey, importApplicable, importRowsToShow, staffRows } from '../app/utils/staff'

/** บุคลากร (staff directory, phase 1): the menu and page access by role (§7.1), and the directory's helpers. */

const base = { id: crypto.randomUUID(), username: 'u', displayName: 'U', email: null }
const staff = { ...base, isStaff: true, isAdmin: false }
const admin = { ...base, isStaff: true, isAdmin: true }
const requester = { ...base, isStaff: false, isAdmin: false }
const hrMe = (over: Partial<HrMe> = {}): HrMe => ({ module: true, enrolled: true, profile: null, grants: [], isSupervisor: false, hrAdmins: [], ...over })

describe('staff menu and access', () => {
  it('no บุคลากร menu while the module is off or unknown', () => {
    expect(hrNavOf(null)).toBeNull()
    expect(hrNavOf(hrMe({ module: false, grants: ['hr_admin'] }))).toBeNull()
    expect(navGroupsFor(staff, null).map(g => g.key)).not.toContain('nav.group.staff')
  })
  it('every staff member gets ข้อมูลของฉัน; a supervisor also gets ทีมของฉัน', () => {
    const keys = (h: HrMe) => navGroupsFor(staff, hrNavOf(h)).find(g => g.key === 'nav.group.staff')!.items.map(i => i.key)
    const phase2 = ['nav.staff.skills', 'nav.staff.catalogue', 'nav.staff.cycles']
    expect(keys(hrMe())).toEqual(['nav.staff.me', 'nav.staff.competency', 'nav.staff.portfolio', ...phase2])
    expect(keys(hrMe({ isSupervisor: true }))).toEqual(['nav.staff.me', 'nav.staff.competency', 'nav.staff.portfolio', 'nav.staff.team', ...phase2, 'nav.staff.portfolios', 'nav.staff.reviews', 'nav.staff.reports'])
    // Phase 5: the committee gets the review queue, the exams and the dashboard; HR readers also get the results.
    expect(keys(hrMe({ grants: ['committee'], committeeGroups: ['IT'] }))).toEqual(['nav.staff.me', 'nav.staff.competency', 'nav.staff.portfolio', ...phase2, 'nav.staff.reviews', 'nav.staff.exams', 'nav.staff.reports'])
    // Not enrolled: the page shows the notice, and the phase 2 pages stay out of the menu.
    expect(keys(hrMe({ enrolled: false }))).toEqual(['nav.staff.me'])
  })
  it('HR readers who are not administrators reach the directory at บุคลากร; administrators already have it', () => {
    const viewer = hrNavOf(hrMe({ grants: ['hr_viewer'] }))
    expect(navItemsFor(staff, viewer).find(i => i.key === 'nav.staff.directory')).toMatchObject({ to: '/admin/people' })
    expect(forbiddenFor(staff, '/admin/people', viewer)).toBeNull()
    expect(forbiddenFor(staff, '/admin/people/', viewer)).toBeNull()
    // Only that page: the rest of /admin stays administrators'.
    expect(forbiddenFor(staff, '/admin/settings', viewer)).toBe('admin')
    expect(forbiddenFor(staff, '/admin/ai', hrNavOf(hrMe({ grants: ['hr_admin'] })))).toBe('admin')
    // Without a grant, or with the module off: forbidden.
    expect(forbiddenFor(staff, '/admin/people', hrNavOf(hrMe()))).toBe('admin')
    expect(forbiddenFor(staff, '/admin/people', hrNavOf(hrMe({ module: false, grants: ['hr_viewer'] })))).toBe('admin')
    const adminKeys = navItemsFor(admin, hrNavOf(hrMe({ grants: ['hr_admin'] }))).map(i => i.key)
    expect(adminKeys).not.toContain('nav.staff.directory')
    expect(adminKeys).toContain('nav.admin.people')
  })
  it('requesters never get the staff pages, grant or not', () => {
    const viewer = hrNavOf(hrMe({ grants: ['hr_viewer'] }))
    expect(navGroupsFor(requester, viewer).map(g => g.key)).toEqual([null])
    expect(forbiddenFor(requester, '/staff/me')).toBe('staff')
    expect(forbiddenFor(requester, '/admin/people', viewer)).toBe('staff')
  })
  it('hr_admin is a reader too; hrAdmin only for hr_admin', () => {
    expect(hrNavOf(hrMe({ grants: ['hr_admin'] }))).toEqual({ isSupervisor: false, reader: true, hrAdmin: true, enrolled: true, committee: false })
    expect(hrNavOf(hrMe({ grants: ['hr_viewer'] }))).toEqual({ isSupervisor: false, reader: true, hrAdmin: false, enrolled: true, committee: false })
    // A committee grant alone (no scoped group) is not a committee seat: hr/me lists the groups.
    expect(hrNavOf(hrMe({ grants: ['committee'] }))).toEqual({ isSupervisor: false, reader: false, hrAdmin: false, enrolled: true, committee: false })
    expect(hrNavOf(hrMe({ grants: ['committee'], committeeGroups: ['IT'] }))).toEqual({ isSupervisor: false, reader: false, hrAdmin: false, enrolled: true, committee: true })
  })
})

const profile = (name: string, over: Partial<StaffProfile> = {}): StaffProfile => ({
  id: crypto.randomUUID(), personId: null, name, username: null, employeeId: '000001', position: '', unit: null, employment: 'active', leftOn: null,
  source: 'manual', supervisor: null, supervisorSince: null, grants: [], version: 1, ...over,
})

describe('staffRows', () => {
  const unit = { id: crypto.randomUUID(), parentId: null, code: 'DEV', nameTh: 'งานพัฒนาระบบ', nameEn: '', activeTo: null }
  const list = [
    profile('สมใจ ทดสอบ', { employeeId: '000587', unit, position: 'นักวิชาการคอมพิวเตอร์' }),
    profile('กมล วิชาการ', { employeeId: '000412', username: 'kamon' }),
    profile('นภา ข้อมูล', { employeeId: '000611', employment: 'left', leftOn: '2026-11-30' }),
  ]
  it('sorts in Thai order, active by default', () => {
    expect(staffRows(list, '', null, 'active').map(p => p.name)).toEqual(['กมล วิชาการ', 'สมใจ ทดสอบ'])
    expect(staffRows(list, '', null, 'all')).toHaveLength(3)
    expect(staffRows(list, '', null, 'left').map(p => p.name)).toEqual(['นภา ข้อมูล'])
  })
  it('searches name, employee ID, username and position; filters by unit', () => {
    expect(staffRows(list, '0005', null, 'all').map(p => p.name)).toEqual(['สมใจ ทดสอบ'])
    expect(staffRows(list, 'KAMON', null, 'all').map(p => p.name)).toEqual(['กมล วิชาการ'])
    expect(staffRows(list, 'วิชาการคอม', null, 'all').map(p => p.name)).toEqual(['สมใจ ทดสอบ'])
    expect(staffRows(list, '', unit.id, 'all').map(p => p.name)).toEqual(['สมใจ ทดสอบ'])
  })
})

describe('CSV import helpers', () => {
  const result = (over: Partial<StaffImportResult> = {}): StaffImportResult => ({
    dryRun: true, applied: false, counts: { create: 1, update: 1, unchanged: 3, error: 0, newUnits: 0 }, newUnits: [], fileError: null,
    rows: [
      { line: 2, employeeId: 'a', outcome: 'unchanged', changes: [], errors: [] },
      { line: 3, employeeId: 'b', outcome: 'update', changes: [{ field: 'position', before: 'x', after: 'y' }], errors: [] },
      { line: 4, employeeId: 'c', outcome: 'create', changes: [], errors: [] },
      { line: 5, employeeId: 'd', outcome: 'error', changes: [], errors: [{ code: 'duplicate' }] },
    ],
    ...over,
  })
  it('applies only a clean dry run with something to write', () => {
    expect(importApplicable(result())).toBe(true)
    expect(importApplicable(result({ counts: { create: 1, update: 0, unchanged: 0, error: 1, newUnits: 0 } }))).toBe(false)
    expect(importApplicable(result({ fileError: 'bad_header' }))).toBe(false)
    expect(importApplicable(result({ counts: { create: 0, update: 0, unchanged: 5, error: 0, newUnits: 0 } }))).toBe(false)
    expect(importApplicable(result({ dryRun: false }))).toBe(false)
    expect(importApplicable(null)).toBe(false)
  })
  it('shows errors first, then new and changed rows; unchanged rows are only counted', () => {
    expect(importRowsToShow(result()).map(r => r.line)).toEqual([5, 4, 3])
  })
})

describe('hrErrorKey', () => {
  it('names each HR refusal', () => {
    expect(hrErrorKey({ data: { error: 'invalid_state', reason: 'line_cycle' } })).toBe('staff.err.lineCycle')
    expect(hrErrorKey({ data: { error: 'version_conflict', version: 3 } })).toBe('staff.err.versionConflict')
    expect(hrErrorKey({ data: { error: 'last_admin', reason: 'hr_admin' } })).toBe('staff.err.lastHrAdmin')
    expect(hrErrorKey({ statusCode: 403 })).toBe('errors.forbidden')
    expect(hrErrorKey({ data: { error: 'self_link' } })).toBe('staff.err.selfLink')
    expect(hrErrorKey({ data: { error: 'invalid_state', reason: 'recorded_by_person' } })).toBe('staff.err.recordedByPerson')
    expect(hrErrorKey({ data: { error: 'invalid_state', reason: 'not_needed' } })).toBe('staff.err.reverifyNotNeeded')
    expect(hrErrorKey({ data: { error: 'four_eyes' } })).toBe('staff.err.fourEyes')
    expect(hrErrorKey({ data: { error: 'invalid_state', reason: 'reason_too_short' } })).toBe('staff.err.reasonTooShort')
  })
})
