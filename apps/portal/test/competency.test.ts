import { describe, expect, it } from 'vitest'
import type { CatalogueImportResult, SkillSummary } from '@yoda/shared'
import { CYCLE_PHASES } from '@yoda/shared'
import {
  beYear,
  catalogueApplicable,
  contentToSave,
  editableContent,
  parseBundle,
  parseHosts,
  phaseStatus,
  skillCounts,
  skillRows,
  timelineRows,
  timelineToPublish,
} from '../app/utils/competency'
import { hrErrorKey } from '../app/utils/staff'
import en from '../i18n/locales/en.json'

/** บุคลากรและสมรรถนะ phase 2 (1.74.0): the skill registry, catalogue import and cycle timeline helpers. */

const skill = (over: Partial<SkillSummary>): SkillSummary => ({
  id: '00000000-0000-4000-8000-000000000001',
  code: 'SK-0001',
  title: 'Skill',
  kind: 'hard',
  fcCodes: [],
  aliases: [],
  state: 'approved',
  currentSeq: 1,
  draftSeq: null,
  draftOrigin: null,
  mergedInto: null,
  updatedAt: '2026-12-01T00:00:00Z',
  version: 1,
  ...over,
})

describe('skill registry', () => {
  const list = [
    skill({ code: 'SK-0001', title: 'Unit testing', fcCodes: ['DEMO-C1'], aliases: ['Testing basics'] }),
    skill({ code: 'SK-0002', title: 'Code review', fcCodes: ['DEMO-C2'], draftSeq: 2 }),
    skill({ code: 'SK-0003', title: 'Pairing', state: 'draft', currentSeq: null, draftSeq: 1 }),
    skill({ code: 'SK-0004', title: 'Old tool', state: 'obsolete' }),
    skill({ code: 'SK-0005', title: 'Merged one', state: 'merged' }),
  ]
  it('searches titles, earlier names and codes; filters by state and competency', () => {
    expect(skillRows(list, 'basics', 'all', null).map((s) => s.code)).toEqual(['SK-0001'])
    expect(skillRows(list, 'sk-0004', 'all', null).map((s) => s.code)).toEqual(['SK-0004'])
    expect(skillRows(list, '', 'waiting', null).map((s) => s.code)).toEqual(['SK-0002', 'SK-0003'])
    expect(skillRows(list, '', 'closed', null).map((s) => s.code).sort()).toEqual(['SK-0004', 'SK-0005'])
    expect(skillRows(list, '', 'approved', 'DEMO-C2').map((s) => s.code)).toEqual(['SK-0002'])
  })
  it('counts the filter chips', () => {
    expect(skillCounts(list)).toEqual({ all: 5, waiting: 2, approved: 2, closed: 2 })
  })
  it('edits all four levels and saves only the filled ones, trimmed', () => {
    const c = editableContent(null)
    expect(c.levels.map((l) => l.level)).toEqual([1, 2, 3, 4])
    c.title = '  Unit testing '
    c.levels[1]!.expectation = ' writes tests '
    c.levels[2]!.evidence = ['  ', ' a test suite ']
    const saved = contentToSave(c)
    expect(saved.title).toBe('Unit testing')
    expect(saved.levels).toEqual([
      { level: 2, expectation: 'writes tests', evidence: [] },
      { level: 3, expectation: '', evidence: ['a test suite'] },
    ])
  })
  it('editing copies the text: the original is untouched', () => {
    const orig = contentToSave({ ...editableContent(null), title: 'A', levels: [{ level: 1, expectation: 'x', evidence: ['e'] }] })
    const ed = editableContent(orig)
    ed.levels[0]!.evidence.push('more')
    expect(orig.levels[0]!.evidence).toEqual(['e'])
  })
})

describe('cycle timeline', () => {
  it('a phase is open on both its first and last day', () => {
    const p = { opensOn: '2027-01-10', closesOn: '2027-01-20' }
    expect(phaseStatus(p, '2027-01-09')).toBe('upcoming')
    expect(phaseStatus(p, '2027-01-10')).toBe('open')
    expect(phaseStatus(p, '2027-01-20')).toBe('open')
    expect(phaseStatus(p, '2027-01-21')).toBe('closed')
  })
  it('lists every phase in order and publishes only the chosen ones, checked', () => {
    const rows = timelineRows([{ phase: 'portfolio', opensOn: '2027-02-01', closesOn: '2027-05-31' }])
    expect(rows.map((r) => r.phase)).toEqual([...CYCLE_PHASES])
    expect(timelineToPublish(rows)).toEqual({ phases: [{ phase: 'portfolio', opensOn: '2027-02-01', closesOn: '2027-05-31' }] })
    expect(timelineToPublish(timelineRows([]))).toEqual({ problem: 'none' })
    const missing = timelineRows([])
    missing[0]!.on = true
    missing[0]!.opensOn = '2027-01-01'
    expect(timelineToPublish(missing)).toEqual({ problem: 'missing', phase: CYCLE_PHASES[0] })
    missing[0]!.closesOn = '2026-12-31'
    expect(timelineToPublish(missing)).toEqual({ problem: 'order', phase: CYCLE_PHASES[0] })
  })
  it('shows fiscal years in the Buddhist era', () => {
    expect(beYear(2027)).toBe(2570)
  })
})

describe('catalogue import', () => {
  const zero = { create: 0, update: 0, unchanged: 0, error: 0 }
  const result = (over: Partial<CatalogueImportResult>): CatalogueImportResult => ({
    dryRun: true,
    applied: false,
    counts: { competencies: { ...zero, create: 2 }, tracks: zero, rubric: zero, policy: zero, skills: zero },
    errors: [],
    fileError: null,
    ...over,
  })
  it('applies only a clean dry run that writes something', () => {
    expect(catalogueApplicable(null)).toBe(false)
    expect(catalogueApplicable(result({}))).toBe(true)
    expect(catalogueApplicable(result({ dryRun: false, applied: true }))).toBe(false)
    expect(catalogueApplicable(result({ fileError: 'empty' }))).toBe(false)
    expect(catalogueApplicable(result({ errors: [{ section: 'tracks', index: 0, code: 'invalid' }] }))).toBe(false)
    expect(catalogueApplicable(result({ counts: { competencies: { ...zero, unchanged: 3 }, tracks: zero, rubric: zero, policy: zero, skills: zero } }))).toBe(false)
  })
  it('reads the HR AI host allow-list as typed', () => {
    expect(parseHosts(' GPU.Example.org\nhttps://llm.example.org:8443/v1, gpu.example.org ')).toEqual(['gpu.example.org', 'llm.example.org'])
    expect(parseHosts('')).toEqual([])
  })
  it('reads a bundle file, or says it is not JSON', () => {
    expect(parseBundle('{"competencies":[]}')).toEqual({ competencies: [] })
    expect(parseBundle('{oops')).toBeNull()
  })
})

describe('phase 2 refusals have words', () => {
  const has = (key: string) => key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], en) !== undefined
  it.each([
    'window_closed', 'own_draft', 'no_draft', 'skill_closed', 'no_change', 'merge_target', 'bad_ai_receipt', 'unknown_competency',
    'code_taken', 'rubric_not_draft', 'rubric_not_approved', 'cycle_closed', 'cycle_not_published', 'already_frozen', 'reason_required',
    'hr_ai_public_host', 'hr_ai_cloud_model', 'cancel_not_own', 'not_cancelled',
  ])('%s', (reason) => {
    const key = hrErrorKey({ data: { error: 'invalid_state', reason } })
    expect(key).not.toBe('staff.err.generic')
    expect(has(key)).toBe(true)
  })
})
