import { describe, expect, it } from 'vitest'
import type { CutoverResult, HrMe, SkillSummary } from '@yoda/shared'
import { CUTOVER_SECTIONS } from '@yoda/shared'
import en from '../i18n/locales/en.json'
import th from '../i18n/locales/th.json'
import { navGroupsFor, hrNavOf } from '../app/utils/nav'
import { CERT_STATUS_COLOR, cutoverApplicable, levelsUpTo, problemOf, skillsFor } from '../app/utils/planning'
import { hrErrorKey } from '../app/utils/staff'

/** บุคลากรและสมรรถนะ, phase 3 (1.75.0): the menu, the plan helpers and the cut-over dry run as the portal reads them. */

const staff = { id: crypto.randomUUID(), username: 'u', displayName: 'U', email: null, isStaff: true, isAdmin: false }
const hrMe = (over: Partial<HrMe> = {}): HrMe => ({ module: true, enrolled: true, profile: null, grants: [], isSupervisor: false, hrAdmins: [], ...over })
const keys = (h: HrMe) => navGroupsFor(staff, hrNavOf(h)).find(g => g.key === 'nav.group.staff')!.items.map(i => i.key)
const at = (o: unknown, k: string): unknown => k.split('.').reduce<unknown>((x, p) => (x as Record<string, unknown> | undefined)?.[p], o)

describe('phase 3 menu', () => {
  it('สมรรถนะของฉัน for everyone enrolled; แผนทีม for HR readers only', () => {
    expect(keys(hrMe())).toContain('nav.staff.competency')
    expect(keys(hrMe())).not.toContain('nav.staff.plans')
    expect(keys(hrMe({ grants: ['hr_viewer'] }))).toContain('nav.staff.plans')
    expect(keys(hrMe({ isSupervisor: true }))).not.toContain('nav.staff.plans')
    expect(keys(hrMe({ enrolled: false }))).toEqual(['nav.staff.me'])
  })
})

describe('plan helpers', () => {
  const members = [{ staffId: 's1', name: 'สมใจ' }] as never
  it('names what keeps a plan from being submitted', () => {
    expect(problemOf('no_expectation:s1', { members })).toEqual({ key: 'staff.plan.problem.noExpectation', values: { name: 'สมใจ' } })
    expect(problemOf('skills:T-DEV:DEMO-C2', { members })).toEqual({ key: 'staff.plan.problem.skills', values: { track: 'T-DEV', fc: 'DEMO-C2' } })
    expect(problemOf('no_rubric', { members }).key).toBe('staff.plan.problem.noRubric')
  })
  it('offers approved skills linked to the competency, in Thai order', () => {
    const s = (title: string, state: SkillSummary['state'], fcCodes: string[]) => ({ id: title, title, state, fcCodes }) as SkillSummary
    const list = [s('ข', 'approved', ['DEMO-C2']), s('ก', 'approved', ['DEMO-C2', 'DEMO-C1']), s('ค', 'draft', ['DEMO-C2']), s('ง', 'approved', ['DEMO-C1'])]
    expect(skillsFor(list, 'DEMO-C2').map(x => x.title)).toEqual(['ก', 'ข'])
    expect(skillsFor(list, null).map(x => x.title)).toEqual(['ก', 'ข', 'ง'])
  })
  it('levels up to the track maximum', () => {
    expect(levelsUpTo(3)).toEqual([1, 2, 3])
    expect(levelsUpTo(0)).toEqual([])
  })
  it('every certification status has a label and an explanation in both languages', () => {
    for (const s of Object.keys(CERT_STATUS_COLOR)) {
      for (const d of [en, th]) {
        expect(at(d, `staff.cert.status.${s}`), s).toBeTypeOf('string')
        expect(at(d, `staff.cert.explain.${s}`), s).toBeTypeOf('string')
      }
    }
  })
  it('names the 7-day cooling of an account an administrator set (1.105.0 re-review 2, N1)', () => {
    expect(hrErrorKey({ data: { error: 'four_eyes', reason: 'credential_cooling' } })).toBe('staff.err.credentialCooling')
    expect(hrErrorKey({ data: { error: 'forbidden', reason: 'credential_cooling' } })).toBe('staff.err.credentialCooling')
  })
  it('maps the four-eyes refusals on certifications to their own messages (1.75.0 review, M1)', () => {
    for (const error of ['self_certification', 'four_eyes']) {
      const key = hrErrorKey({ data: { error } })
      expect(key).toMatch(/^staff\.err\./)
      expect(at(th, key), key).toBeTypeOf('string')
    }
  })
  it('maps the phase 3 refusals to their own messages', () => {
    for (const reason of ['plan_incomplete', 'plan_submitted', 'plan_approved', 'skill_not_linked', 'above_track_max', 'already_verified']) {
      const key = hrErrorKey({ data: { error: 'invalid_state', reason } })
      expect(key).toMatch(/^staff\.err\./)
      expect(at(en, key), key).toBeTypeOf('string')
    }
  })
})

describe('cut-over dry run', () => {
  const counts = (create = 0) => Object.fromEntries(CUTOVER_SECTIONS.map(s => [s, { create, unchanged: 0, conflict: 0, error: 0 }])) as CutoverResult['counts']
  const r = (o: Partial<CutoverResult> = {}): CutoverResult => ({ dryRun: true, applied: false, counts: counts(1), errors: [], conflicts: [], people: { named: 1, linked: 1, notLinked: 0 }, fileError: null, bundleHash: 'h', ...o })
  it('applies only a clean dry run with something to write; conflicts alone do not block', () => {
    expect(cutoverApplicable(r())).toBe(true)
    expect(cutoverApplicable(r({ conflicts: [{ section: 'expectations', index: 0, code: 'expectation_exists' }] }))).toBe(true)
    expect(cutoverApplicable(r({ errors: [{ section: 'plans', index: 0, code: 'unknown_cycle' }] }))).toBe(false)
    expect(cutoverApplicable(r({ fileError: 'wrong_format' }))).toBe(false)
    expect(cutoverApplicable(r({ counts: counts(0) }))).toBe(false)
    expect(cutoverApplicable(r({ dryRun: false }))).toBe(false)
    expect(cutoverApplicable(null)).toBe(false)
  })
  it('every section, file error and row code the server sends has a message', () => {
    for (const s of CUTOVER_SECTIONS) expect(at(en, `staff.cutover.sections.${s}`)).toBeTypeOf('string')
    for (const f of ['not_an_object', 'wrong_format', 'wrong_version', 'empty', 'too_large']) expect(at(th, `staff.cutover.fileError.${f}`)).toBeTypeOf('string')
    for (const c of ['invalid', 'not_a_list', 'duplicate_ref', 'unknown_employee', 'unknown_track', 'unknown_competency', 'unknown_cycle', 'unknown_skill', 'unknown_expectation', 'skill_not_linked', 'above_track_max', 'expectation_exists', 'idp_exists', 'plan_exists']) {
      expect(at(th, `staff.cutover.error.${c}`), c).toBeTypeOf('string')
    }
  })
})
