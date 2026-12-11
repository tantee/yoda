import { describe, expect, it } from 'vitest'
import type { EvidenceItem, HrMe, Portfolio } from '@yoda/shared'
import en from '../i18n/locales/en.json'
import th from '../i18n/locales/th.json'
import { hrNavOf, navGroupsFor } from '../app/utils/nav'
import { countdownOf, coverageColor, evidenceOrder, linkTargets, openSuggestions, portfolioAiBlockKey, validateEvidence } from '../app/utils/portfolio'
import { hrErrorKey } from '../app/utils/staff'

/** บุคลากรและสมรรถนะ, phase 4 (1.76.0): the menu and the portfolio helpers as the portal reads them. */

const staff = { id: crypto.randomUUID(), username: 'u', displayName: 'U', email: null, isStaff: true, isAdmin: false }
const hrMe = (over: Partial<HrMe> = {}): HrMe => ({ module: true, enrolled: true, profile: null, grants: [], isSupervisor: false, hrAdmins: [], ...over })
const keys = (h: HrMe) => navGroupsFor(staff, hrNavOf(h)).find((g) => g.key === 'nav.group.staff')!.items.map((i) => i.key)
const at = (o: unknown, k: string): unknown => k.split('.').reduce<unknown>((x, p) => (x as Record<string, unknown> | undefined)?.[p], o)

describe('phase 4 menu', () => {
  it('แฟ้มผลงานของฉัน for everyone enrolled; แฟ้มผลงานของทีม for supervisors and HR readers', () => {
    expect(keys(hrMe())).toContain('nav.staff.portfolio')
    expect(keys(hrMe())).not.toContain('nav.staff.portfolios')
    expect(keys(hrMe({ isSupervisor: true }))).toContain('nav.staff.portfolios')
    expect(keys(hrMe({ grants: ['hr_viewer'] }))).toContain('nav.staff.portfolios')
    expect(keys(hrMe({ enrolled: false }))).toEqual(['nav.staff.me'])
  })
})

describe('portfolio helpers', () => {
  it('counts down to the cut-off', () => {
    expect(countdownOf({ closesOn: null, daysLeft: null, open: false }).key).toBe('staff.portfolio.cutoff.none')
    expect(countdownOf({ closesOn: '2027-03-31', daysLeft: 0, open: false })).toMatchObject({ key: 'staff.portfolio.cutoff.closed', color: 'error' })
    expect(countdownOf({ closesOn: '2027-03-31', daysLeft: 0, open: true }).key).toBe('staff.portfolio.cutoff.today')
    expect(countdownOf({ closesOn: '2027-03-31', daysLeft: 5, open: true })).toMatchObject({ values: { n: 5 }, color: 'warning' })
    expect(countdownOf({ closesOn: '2027-03-31', daysLeft: 30, open: true }).color).toBe('info')
  })

  it('accepts only the evidence types core reads', () => {
    expect(validateEvidence({ size: 10, type: 'application/pdf' })).toBeNull()
    expect(validateEvidence({ size: 10, type: 'text/plain; charset=utf-8' })).toBeNull()
    expect(validateEvidence({ size: 10, type: 'application/zip' })).toBe('errors.unsupportedType')
    expect(validateEvidence({ size: 100 * 1024 * 1024, type: 'image/png' })).toBe('errors.tooLarge')
  })

  it('colours coverage by the rubric threshold, not by a score', () => {
    expect(coverageColor({ reachesThreshold: true, met: 1, total: 3 })).toBe('success')
    expect(coverageColor({ reachesThreshold: false, met: 1, total: 3 })).toBe('warning')
    expect(coverageColor({ reachesThreshold: null, met: 2, total: 2 })).toBe('success')
    expect(coverageColor({ reachesThreshold: false, met: 0, total: 3 })).toBeUndefined()
  })

  const item = (over: Partial<EvidenceItem>): EvidenceItem =>
    ({ id: crypto.randomUUID(), stale: false, workDate: '2027-01-01', createdAt: '2027-01-01T00:00:00Z', links: [], analysis: null, ...over }) as EvidenceItem

  it('offers the suggestions not yet linked, and only the checklist as link targets', () => {
    const s1 = { kind: 'criterion', id: 'c1', code: 'K1', title: 'a', confidence: 'high', page: 1, reason: '' } as const
    const s2 = { kind: 'skill', id: 's1', code: null, title: 'b', confidence: 'low', page: null, reason: '' } as const
    const e = item({ analysis: { state: 'proposed', suggestions: [s1, s2] } as never, links: [{ criterionId: 'c1', skillId: null } as never] })
    expect(openSuggestions(e).map((s) => s.id)).toEqual(['s1'])
    expect(openSuggestions(item({ analysis: { state: 'failed', suggestions: [s1] } as never }))).toEqual([])
    const p = {
      coverage: {
        competencies: [{ code: 'FC1', title: 'x', criteria: [{ id: 'c1', code: 'K1', title: 'a' }, { id: 'c2', code: 'K2', title: 'b' }] }],
        skills: [{ skillId: 's1', title: 'REST', competencyCode: 'FC1' }],
      },
    } as unknown as Portfolio
    expect(linkTargets(p, e).map((t) => t.id)).toEqual(['c2', 's1'])
  })

  it('lists current evidence first, newest work first, stale last', () => {
    const a = item({ id: 'a', workDate: '2026-01-01' })
    const b = item({ id: 'b', workDate: '2027-01-01' })
    const c = item({ id: 'c', workDate: '2027-06-01', stale: true })
    expect(evidenceOrder([c, a, b]).map((x) => x.id)).toEqual(['b', 'a', 'c'])
  })

  it('names every refusal and block in both languages', () => {
    for (const act of ['portfolio_open', 'portfolio_update', 'evidence_add', 'evidence_update', 'evidence_remove', 'evidence_link', 'evidence_unlink', 'evidence_ai', 'evidence_purge', 'evidence_purge_notice', 'evidence_refused']) {
      for (const l of [en, th]) expect(typeof at(l, `staff.audit.action.${act}`), act).toBe('string')
    }
    for (const reason of ['cutoff_passed', 'portfolio_closed', 'not_in_checklist', 'not_suggested', 'already_added', 'file_no_ai', 'portfolio_no_ai', 'project_no_ai', 'not_readable', 'removed', 'purged', 'not_visible']) {
      const key = hrErrorKey({ data: { error: 'invalid_state', reason } })
      expect(key).not.toBe('errors.generic')
      for (const l of [en, th]) expect(typeof at(l, key), `${key}`).toBe('string')
    }
    for (const b of ['file_no_ai', 'portfolio_no_ai', 'project_no_ai', 'not_readable', 'removed', 'not_owner', 'hr_ai_off', 'hr_ai_cloud_model']) {
      for (const l of [en, th]) expect(typeof at(l, portfolioAiBlockKey(b)), b).toBe('string')
    }
    for (const k of ['nav.staff.portfolio', 'nav.staff.portfolios', 'staff.portfolio.aiWithheld']) for (const l of [en, th]) expect(typeof at(l, k)).toBe('string')
  })
})
