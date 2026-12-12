import type {
  ApplicationDetail,
  ApplicationSummary,
  CatalogueImportResult,
  Certification,
  Cycle,
  CycleDetail,
  Dashboard,
  EligibilityRow,
  EvidenceItem,
  ExamGroup,
  MyAssessment,
  MyPortfolio,
  Portfolio,
  Publication,
  Publishable,
  Rollover,
  RubricVersion,
  SkillSummary,
  StaffDetail,
  TeamPlan,
} from '@yoda/shared'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { and, eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agendas, assessmentApplications, assessmentDecisions, assessmentResults, certifications, examComponents, examConfigs, examScores, hrAudit, mandatorySittings, resultPublications } from '../src/db/schema.js'
import { autoSubmit } from '../src/staff/assessment.js'
import { rolloverOutcome } from '../src/staff/results.js'
import { bandsOf, criterionPoints, cut2, examResult, frac, fractionText, hundredths, meets, scoreDocument, weightsTotal100 } from '../src/staff/scorer.js'
import { SANDBOX } from '../src/extract/sandbox.js'
import { bangkokDate } from '../src/status/health.js'
import { addDays } from '../src/timesheet/service.js'
import { linkOwnRecord, resetDb, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

/**
 * บุคลากรและสมรรถนะ, phase 5 (docs/design/staff-management-proposal.md §6.4, §7.1, §11 row 5, §12): the deterministic
 * scorer's fixtures (one document counted once, missing criteria in the denominator, no rounding across a threshold),
 * submission and its snapshot, the review queues per role and track group, manual scores, exams (drafts only for the
 * committee and HR admins), publication citing the meeting, immutability, corrections, four eyes on certifications
 * from publication, rollover, the eligibility list without amounts and the dashboard. Synthetic data only (D11).
 */

let app: FastifyInstance
let boss: Who
let hr: Who // HR admin
let hr2: Who // a second HR admin (four eyes)
let viewer: Who // HR viewer
let sup: Who // supervisor of dev and dev2
let sup2: Who // supervisor of other
let com: Who // committee, group G1
let com2: Who // committee, group G2
let dev: Who
let dev2: Who
let other: Who
let ids: Record<string, string>

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
const call = (who: Who, method: Method, url: string, payload?: unknown) => app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })
const ok = async <T>(who: Who, method: Method, url: string, payload?: unknown, status = 200): Promise<T> => {
  const res = await call(who, method, url, payload)
  expect(res.statusCode, `${method} ${url}: ${res.body}`).toBe(status)
  return (res.body ? res.json() : undefined) as T
}
const fails = async (who: Who, method: Method, url: string, payload: unknown, status: number, reason?: string) => {
  const res = await call(who, method, url, payload)
  expect(res.statusCode, `${method} ${url}: ${res.body}`).toBe(status)
  if (reason) expect(res.json().reason ?? res.json().error).toBe(reason)
  return res.json()
}
const today = () => bangkokDate()
const refused = async (p: Promise<unknown>, pattern: RegExp) => {
  const err = await p.then(
    () => null,
    (e: unknown) => e as { message: string; cause?: { message?: string } },
  )
  expect(err, 'the write went through').not.toBeNull()
  expect(`${err!.message} ${err!.cause?.message ?? ''}`).toMatch(pattern)
}

function multipart(file: { name: string; type: string; data: Buffer }, fields: Record<string, string> = {}) {
  const b = '----yodaAssessmentBoundary'
  const parts: Buffer[] = []
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`))
  parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`), file.data, Buffer.from(`\r\n--${b}--\r\n`))
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${b}` } }
}
const upload = (who: Who, url: string, file: { name: string; type: string; data: Buffer }, fields: Record<string, string>) => {
  const m = multipart(file, fields)
  return app.inject({ method: 'POST', url, headers: { ...auth(who), ...m.headers }, payload: m.payload })
}
const addFile = async (who: Who, portfolioId: string, text: string) => {
  const res = await upload(who, `/hr/portfolios/${portfolioId}/evidence`, { name: 'ผลงาน.txt', type: 'text/plain', data: Buffer.from(text) }, { title: 'รายงานผลงาน', workDate: addDays(today(), -10) })
  expect(res.statusCode, res.body).toBe(201)
  return res.json() as EvidenceItem
}
/** A one-page PDF (parsed in the sandbox). */
function makePdf(text: string): Buffer {
  const content = `BT /F1 12 Tf 20 100 Td (${text}) Tj ET`
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  objs.forEach((o, i) => {
    offsets.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

const BUNDLE = {
  competencies: [
    { code: 'DEMO-C1', titleTh: 'การวิเคราะห์ความต้องการ' },
    { code: 'DEMO-C2', titleTh: 'การพัฒนาซอฟต์แวร์' },
  ],
  tracks: [
    { code: 'T-DEV', nameTh: 'นักพัฒนาระบบ', groupCode: 'G1', maxLevel: 4 },
    { code: 'T-OPS', nameTh: 'ผู้ดูแลระบบ', groupCode: 'G2', maxLevel: 4 },
  ],
  rubric: {
    label: 'เกณฑ์ทดลอง 1',
    requirements: [
      { trackCode: 'T-DEV', competencyCode: 'DEMO-C2', careerLevel: 2, requiredLevel: 2 },
      { trackCode: 'T-DEV', competencyCode: 'DEMO-C1', careerLevel: 2, requiredLevel: 1 },
    ],
    criteria: [
      { competencyCode: 'DEMO-C2', level: 2, code: 'K2-1', title: 'ออกแบบและพัฒนาโมดูลได้เอง', rule: { minEvidence: 2 } },
      { competencyCode: 'DEMO-C2', level: 2, code: 'K2-2', title: 'เขียนชุดทดสอบอัตโนมัติ' },
      { competencyCode: 'DEMO-C2', level: 2, code: 'K2-3', title: 'ทบทวนโค้ดของผู้อื่น', manualReview: true },
      { competencyCode: 'DEMO-C1', level: 1, code: 'K1-1', title: 'เก็บความต้องการจากผู้ใช้' },
    ],
    thresholds: [
      { competencyCode: 'DEMO-C2', level: 2, minPercent: 60, operator: '>=' },
      { competencyCode: 'DEMO-C1', level: 1, minPercent: 100, operator: '>=' },
    ],
  },
  policy: { label: 'นโยบายทดลอง', rules: { validityYears: { '1': null, '2': null, '3': 2, '4': 2 }, renewOnMajorUpdate: false, failStepDown: true, mandatorySitting: true, evidenceMaxAgeMonths: 24 } },
  skills: [
    { kind: 'hard', title: 'การออกแบบ API แบบ REST', fcLinks: [{ code: 'DEMO-C2' }] },
    { kind: 'hard', title: 'การเขียนชุดทดสอบอัตโนมัติ', fcLinks: [{ code: 'DEMO-C2' }] },
    { kind: 'soft', title: 'การสื่อสารกับผู้ใช้งาน', fcLinks: [{ code: 'DEMO-C1' }] },
    { kind: 'soft', title: 'การเก็บความต้องการ', fcLinks: [{ code: 'DEMO-C1' }] },
  ],
}

async function setup(): Promise<void> {
  ids = {}
  await ok(boss, 'PUT', '/admin/staff-module', { enabled: true })
  await ok(boss, 'POST', '/hr/grants', { personId: hr.id, grant: 'hr_admin' }, 201)
  for (const [key, who, emp] of [
    ['hr', hr, '400001'],
    ['hr2', hr2, '400002'],
    ['viewer', viewer, '400003'],
    ['sup', sup, '400004'],
    ['sup2', sup2, '400005'],
    ['com', com, '400006'],
    ['com2', com2, '400007'],
    ['dev', dev, '400008'],
    ['dev2', dev2, '400009'],
    ['other', other, '400010'],
  ] as const) {
    ids[key] = (await ok<StaffDetail>(hr, 'POST', '/hr/staff', { employeeId: emp, name: key, ...(who !== hr && { personId: who.id }) }, 201)).id
    if (who === hr) await linkOwnRecord(ids[key]!, hr.id)
  }
  for (const [s, b] of [['dev', 'sup'], ['dev2', 'sup'], ['other', 'sup2']] as const) {
    await ok(hr, 'POST', `/hr/staff/${ids[s]}/supervisor`, { supervisorId: ids[b], validFrom: addDays(today(), -30) })
  }
  await ok(hr, 'POST', '/hr/grants', { personId: viewer.id, grant: 'hr_viewer' }, 201)
  await ok(hr, 'POST', '/hr/grants', { personId: hr2.id, grant: 'hr_admin' }, 201)
  await ok<CatalogueImportResult>(hr, 'POST', '/hr/catalogue/import', { bundle: BUNDLE, dryRun: false, commandId: randomUUID() })
  // The committee is scoped to a track group that exists.
  await fails(hr, 'POST', '/hr/grants', { personId: com.id, grant: 'committee' }, 400)
  await fails(hr, 'POST', '/hr/grants', { personId: com.id, grant: 'committee', scope: 'NOPE' }, 409, 'unknown_track_group')
  await fails(hr, 'POST', '/hr/grants', { personId: com.id, grant: 'hr_viewer', scope: 'G1' }, 400)
  await ok(hr, 'POST', '/hr/grants', { personId: com.id, grant: 'committee', scope: 'G1' }, 201)
  await ok(hr, 'POST', '/hr/grants', { personId: com2.id, grant: 'committee', scope: 'G2' }, 201)
  const rubric = (await ok<RubricVersion[]>(hr, 'GET', '/hr/rubrics'))[0]!
  await ok(hr, 'POST', `/hr/rubrics/${rubric.id}/state`, { state: 'approved' })
  ids.rubric = rubric.id
  for (const s of await ok<SkillSummary[]>(hr, 'GET', '/hr/skills')) await ok(hr, 'POST', `/hr/skills/${s.id}/decisions`, { decision: 'approve', version: s.version, commandId: randomUUID() })
  for (const s of await ok<SkillSummary[]>(hr, 'GET', '/hr/skills')) ids[s.title] = s.id
  for (const t of await ok<{ id: string; code: string }[]>(hr, 'GET', '/hr/planning/tracks')) ids[t.code] = t.id
}

async function cycle(label = 'รอบทดลอง 2570', fy = 2027): Promise<CycleDetail> {
  const c = await ok<Cycle>(hr, 'POST', '/hr/cycles', { label, assessmentFy: fy, certificationFy: fy + 1, rubricVersionId: ids.rubric }, 201)
  return ok<CycleDetail>(hr, 'POST', `/hr/cycles/${c.id}/timeline`, {
    version: c.version,
    phases: [
      { phase: 'supervisor_planning', opensOn: addDays(today(), -5), closesOn: addDays(today(), 10) },
      { phase: 'portfolio', opensOn: addDays(today(), -5), closesOn: addDays(today(), 30) },
    ],
  })
}

async function approvedPlan(cycleId: string): Promise<void> {
  for (const s of [ids.dev!, ids.dev2!]) await ok(sup, 'POST', '/hr/expectations', { cycleId, staffId: s, trackId: ids['T-DEV'], expectedLevel: 2, seq: 0, reason: 'ตามแผนหน่วยงาน', commandId: randomUUID() })
  let p = await ok<TeamPlan>(sup, 'GET', `/hr/plans/mine?cycleId=${cycleId}`)
  p = await ok<TeamPlan>(sup, 'PUT', '/hr/plans/mine/skills', { cycleId, version: p.version, trackId: ids['T-DEV'], competencyCode: 'DEMO-C2', skillIds: [ids['การออกแบบ API แบบ REST'], ids['การเขียนชุดทดสอบอัตโนมัติ']] })
  p = await ok<TeamPlan>(sup, 'PUT', '/hr/plans/mine/skills', { cycleId, version: p.version, trackId: ids['T-DEV'], competencyCode: 'DEMO-C1', skillIds: [ids['การสื่อสารกับผู้ใช้งาน'], ids['การเก็บความต้องการ']] })
  await ok(sup, 'POST', '/hr/plans/mine/submit', { cycleId, version: p.version, commandId: randomUUID() })
  await ok(hr, 'POST', `/hr/plans/${p.id}/decision`, { decision: 'approve', version: p.version + 1, commandId: randomUUID() })
}

const criterion = (p: Portfolio, code: string) => p.coverage.competencies.flatMap((c) => c.criteria).find((c) => c.code === code)!

/** A portfolio covering K2-1 (two documents, one linked twice), K2-2 and K1-1. */
async function fullPortfolio(who: Who, cycleId: string): Promise<Portfolio> {
  const p = (await ok<MyPortfolio>(who, 'POST', '/hr/portfolio', { cycleId, trackId: ids['T-DEV'], targetLevel: 2 })).portfolio!
  const e1 = await addFile(who, p.id, 'ระบบนัดหมายผู้ป่วย: ออกแบบโมดูล')
  const e2 = await addFile(who, p.id, 'ชุดทดสอบอัตโนมัติของระบบ')
  const link = (e: EvidenceItem, code: string) => ok(who, 'POST', `/hr/evidence/${e.id}/links`, { criterionId: criterion(p, code).id })
  await link(e1, 'K2-1')
  await link(e2, 'K2-1')
  await link(e2, 'K2-2')
  await link(e1, 'K1-1')
  return p
}

const submit = (who: Who, portfolioId: string, extra: object = {}) => ok<ApplicationDetail>(who, 'POST', '/hr/applications', { portfolioId, commandId: randomUUID(), ...extra })
const meeting = async (title: string, at: Date, state = 'held'): Promise<string> => {
  const [m] = await (await testDb()).insert(agendas).values({ title, meetingAt: at, endsAt: new Date(at.getTime() + 3_600_000), createdBy: hr.id, state }).returning()
  return m!.id
}
const examConfig = {
  components: [
    { name: 'ข้อเขียน', maxScore: 100, weight: 33.33, minPercent: 50 },
    { name: 'สัมภาษณ์', maxScore: 100, weight: 33.33 },
    { name: 'นำเสนอผลงาน', maxScore: 100, weight: 33.34 },
  ],
  passRules: { '2': { minTotal: 60, operator: '>=' } },
  reason: 'มติคณะกรรมการ',
}

/** Through supervisor approval, the committee's manual score and document pass, into a published exam group. */
async function toExam(applicationId: string, groupId: string): Promise<void> {
  await ok(sup, 'POST', `/hr/applications/${applicationId}/supervisor`, { decision: 'approve', commandId: randomUUID() })
  const d = await ok<ApplicationDetail>(com, 'GET', `/hr/applications/${applicationId}`)
  const k23 = d.score!.competencies.flatMap((c) => c.criteria).find((c) => c.code === 'K2-3')!
  await ok(com, 'POST', `/hr/applications/${applicationId}/scores`, { criterionId: k23.criterionId, points: 1, reason: 'ทบทวนโค้ดของทีมสม่ำเสมอ', commandId: randomUUID() })
  await ok(com, 'POST', `/hr/applications/${applicationId}/committee`, { decision: 'document_pass', reason: 'เอกสารครบตามเกณฑ์', commandId: randomUUID() })
  await ok(hr, 'POST', `/hr/exam-groups/${groupId}/candidates`, { applicationId })
}
const scoresFor = (g: ExamGroup, values: number[]) => ({ scores: g.config!.components.map((c, i) => ({ componentId: c.id, score: values[i]! })), commandId: randomUUID() })

describe('the scorer, the exam total and the rollover rules (pure, §12 fixtures)', () => {
  const crit = (id: string, competencyId: string, rule: Record<string, unknown> = {}, manualReview = false) => ({ id, competencyId, variant: '', level: 2, code: id, title: id, manualReview, rule })
  const reqs = [
    { competencyId: 'A', code: 'A', title: 'A', requiredLevel: 2 },
    { competencyId: 'B', code: 'B', title: 'B', requiredLevel: 2 },
  ]

  it('counts one document once, keeps missing criteria in the denominator and never rounds across a threshold', () => {
    const criteria = [crit('a1', 'A'), crit('a2', 'A'), crit('a3', 'A'), crit('b1', 'B')]
    const links = [
      { evidenceId: 'e1', criterionId: 'a1', skillId: null },
      { evidenceId: 'e1', criterionId: 'a1', skillId: null },
      { evidenceId: 'e1', criterionId: 'a2', skillId: null },
      { evidenceId: 'stale', criterionId: 'a3', skillId: null },
      { evidenceId: 'e2', criterionId: 'b1', skillId: null },
    ]
    const run = (minPercent: string, operator: '>' | '>=') =>
      scoreDocument({ reqs, criteria, thresholds: [{ competencyId: 'A', variant: '', level: 2, minPercent, operator }, { competencyId: 'B', variant: '', level: 2, minPercent: '100', operator: '>=' }], links, counted: new Set(['e1', 'e2']), manual: new Map() })
    // 2 of 3 criteria = 66.666…%: below 66.67 under either operator, above 66.66 under either.
    const s = run('66.67', '>=')
    expect(s.competencies[0]).toMatchObject({ points: 2, maxPoints: 3, percent: 66.66, reaches: false })
    expect(s.competencies[0]!.criteria.map((c) => c.evidenceCount)).toEqual([1, 1, 0])
    expect(run('66.67', '>').competencies[0]!.reaches).toBe(false)
    expect(run('66.66', '>=').competencies[0]!.reaches).toBe(true)
    expect(run('66.66', '>').competencies[0]!.reaches).toBe(true)
    expect(run('66.66', '>').passes).toBe(true)
    // Exactly at the bar: only `>=` reaches it.
    const half = (op: '>' | '>=') => scoreDocument({ reqs: [reqs[0]!], criteria: [crit('a1', 'A'), crit('a2', 'A')], thresholds: [{ competencyId: 'A', variant: '', level: 2, minPercent: 50, operator: op }], links: [{ evidenceId: 'e', criterionId: 'a1', skillId: null }], counted: new Set(['e']), manual: new Map() })
    expect([half('>=').passes, half('>').passes]).toEqual([true, false])
    // A required competency with no criteria (or no threshold) is unknown, never a pass.
    const missing = scoreDocument({ reqs, criteria: [crit('a1', 'A')], thresholds: [{ competencyId: 'A', variant: '', level: 2, minPercent: 0, operator: '>=' }], links: [], counted: new Set(), manual: new Map() })
    expect(missing.competencies.map((c) => c.reaches)).toEqual([true, null])
    expect(missing.passes).toBe(false)
  })

  it('scores bands and manual-review criteria as data, a pending manual score counting 0 in the denominator', () => {
    expect(bandsOf({ bands: [{ minEvidence: 1, points: 1 }, { minEvidence: 3, points: 3 }, { minEvidence: 'x', points: 9 }] })).toEqual([{ minEvidence: 3, points: 3 }, { minEvidence: 1, points: 1 }])
    expect(criterionPoints({ bands: [{ minEvidence: 1, points: 1 }, { minEvidence: 3, points: 3 }] }, 0)).toEqual({ points: 0, maxPoints: 3 })
    expect(criterionPoints({ bands: [{ minEvidence: 1, points: 1 }, { minEvidence: 3, points: 3 }] }, 2)).toEqual({ points: 1, maxPoints: 3 })
    expect(criterionPoints({ bands: [{ minEvidence: 1, points: 1 }, { minEvidence: 3, points: 3 }] }, 7)).toEqual({ points: 3, maxPoints: 3 })
    expect(criterionPoints({ minEvidence: 2, points: 4 }, 1)).toEqual({ points: 0, maxPoints: 4 })
    expect(criterionPoints({ minEvidence: 2, points: 4 }, 2)).toEqual({ points: 4, maxPoints: 4 })
    expect(criterionPoints({}, 1)).toEqual({ points: 1, maxPoints: 1 })
    const criteria = [crit('a1', 'A', { bands: [{ minEvidence: 1, points: 2 }] }), crit('m', 'A', { points: 2 }, true)]
    const base = { reqs: [reqs[0]!], criteria, thresholds: [{ competencyId: 'A', variant: '', level: 2, minPercent: 75, operator: '>=' as const }], links: [{ evidenceId: 'e', criterionId: 'a1', skillId: null }, { evidenceId: 'e', criterionId: 'm', skillId: null }], counted: new Set(['e']) }
    const pending = scoreDocument({ ...base, manual: new Map() })
    expect(pending).toMatchObject({ pendingManual: 1, passes: false })
    expect(pending.competencies[0]).toMatchObject({ points: 2, maxPoints: 4 })
    // A manual score above the criterion's maximum counts as the maximum.
    expect(scoreDocument({ ...base, manual: new Map([['m', 9]]) }).competencies[0]).toMatchObject({ points: 4, reaches: true })
    expect(scoreDocument({ ...base, manual: new Map([['m', 1]]) })).toMatchObject({ pendingManual: 0, passes: true })
  })

  it('totals exam scores exactly: weights total 100 in hundredths, component minimums, both operators', () => {
    expect(hundredths('66.67')).toBe(6667n)
    expect(hundredths(33.3)).toBe(3330n)
    expect(weightsTotal100([{ weight: '33.33' }, { weight: '33.33' }, { weight: '33.34' }])).toBe(true)
    expect(weightsTotal100([{ weight: 33.33 }, { weight: 33.33 }, { weight: 33.33 }])).toBe(false)
    const comps = [
      { id: 'w', maxScore: '100', weight: '33.33', minPercent: '50' },
      { id: 'o', maxScore: '100', weight: '33.33', minPercent: null },
      { id: 'p', maxScore: '50', weight: '33.34', minPercent: null },
    ]
    const at = (w: string, o: string, p: string, rule: { minTotal: number; operator: '>' | '>=' } = { minTotal: 60, operator: '>=' }) => examResult(comps, new Map([['w', w], ['o', o], ['p', p]]), rule)
    const sixty = at('60', '60', '30')
    expect([cut2(sixty.total), sixty.passes]).toEqual(['60.00', true])
    expect(at('60', '60', '30', { minTotal: 60, operator: '>' }).passes).toBe(false)
    // 59.666…: shown as 59.66 (cut), never rounded up to pass.
    const below = at('60', '60', '29.5')
    expect([cut2(below.total), below.passes, fractionText(below.total)]).toEqual(['59.66', false, '298333/5000'])
    // Below a component's minimum fails whatever the total.
    expect(at('49', '100', '50')).toMatchObject({ minimumsMet: false, passes: false })
    // A missing score fails.
    expect(examResult(comps, new Map([['w', '100'], ['o', '100']]), { minTotal: 10, operator: '>=' }).passes).toBe(false)
    expect(meets(frac(2n, 3n), frac(6667n, 10000n), '>=')).toBe(false)
  })

  it('rolls over by the policy: certified, step-down from level 2 up, failed kept, carried forward with a mandatory sitting', () => {
    const rules = { failStepDown: true, mandatorySitting: true }
    expect(rolloverOutcome(rules, { result: { outcome: 'passed', levelAwarded: 3 }, heldInTrack: 2, heldAny: 2 })).toEqual({ outcome: 'certified', fromLevel: 2, toLevel: 3, mandatory: false })
    expect(rolloverOutcome(rules, { result: { outcome: 'maintained', levelAwarded: 2 }, heldInTrack: 2, heldAny: 2 })).toMatchObject({ outcome: 'certified', toLevel: 2 })
    expect(rolloverOutcome(rules, { result: { outcome: 'failed', levelAwarded: null }, heldInTrack: 3, heldAny: 3 })).toEqual({ outcome: 'stepped_down', fromLevel: 3, toLevel: 2, mandatory: false })
    expect(rolloverOutcome(rules, { result: { outcome: 'absent', levelAwarded: null }, heldInTrack: 1, heldAny: 1 })).toMatchObject({ outcome: 'failed_kept', toLevel: 1 })
    expect(rolloverOutcome({ ...rules, failStepDown: false }, { result: { outcome: 'failed', levelAwarded: null }, heldInTrack: 3, heldAny: 3 })).toMatchObject({ outcome: 'failed_kept', toLevel: 3 })
    expect(rolloverOutcome(rules, { result: null, heldInTrack: null, heldAny: 2 })).toEqual({ outcome: 'carried_forward', fromLevel: 2, toLevel: 2, mandatory: true })
    expect(rolloverOutcome({ ...rules, mandatorySitting: false }, { result: null, heldInTrack: null, heldAny: 2 })).toMatchObject({ mandatory: false })
    expect(rolloverOutcome(rules, { result: null, heldInTrack: null, heldAny: null })).toBeNull()
  })
})

describe('assessment, exams, publication and rollover (phase 5)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    app = await makeApp()
    boss = await login(app, 'boss')
    hr = await login(app, 'hr', { staff: true, name: 'ปรียา บุคคล' })
    hr2 = await login(app, 'hr2', { staff: true, name: 'สุดา ทะเบียน' })
    viewer = await login(app, 'viewer', { staff: true, name: 'ธนา บริการ' })
    sup = await login(app, 'sup', { staff: true, name: 'กมล วิชาการ' })
    sup2 = await login(app, 'sup2', { staff: true, name: 'วรา ระบบดี' })
    com = await login(app, 'com', { staff: true, name: 'อรุณ กรรมการ' })
    com2 = await login(app, 'com2', { staff: true, name: 'ชนก ปฏิบัติการ' })
    dev = await login(app, 'dev', { staff: true, name: 'สมใจ ใจดี' })
    dev2 = await login(app, 'dev2', { staff: true, name: 'ปกรณ์ เครือข่าย' })
    other = await login(app, 'other', { staff: true, name: 'นภา ข้อมูล' })
    await setup()
  })
  afterEach(async () => {
    await app.close()
  })

  it('submits a frozen snapshot, reviews it per role and track group, and records committee and HR reads', async () => {
    const c = await cycle()
    await approvedPlan(c.id)
    const p = await fullPortfolio(dev, c.id)
    let mine = await ok<MyAssessment>(dev, 'GET', `/hr/assessment/mine?cycleId=${c.id}`)
    expect(mine).toMatchObject({ cycleId: c.id, submitBy: addDays(today(), 30), canSubmit: true, mandatory: false, application: null })
    // Nobody else submits for dev but an HR admin, with a reason.
    await fails(sup, 'POST', '/hr/applications', { portfolioId: p.id, commandId: randomUUID() }, 404)
    await fails(hr, 'POST', '/hr/applications', { portfolioId: p.id, commandId: randomUUID() }, 409, 'reason_required')
    const cmd = randomUUID()
    const app1 = await submit(dev, p.id, { commandId: cmd })
    expect(app1).toMatchObject({ state: 'submitted', kind: 'upgrade', targetLevel: 2, trackCode: 'T-DEV', trackGroup: 'G1', autoSubmitted: false, score: null })
    expect(app1.snapshotHash).toMatch(/^[0-9a-f]{64}$/)
    expect(app1.evidence).toHaveLength(2)
    // A double submit with the same command gets the same answer; another is refused.
    expect((await submit(dev, p.id, { commandId: cmd })).id).toBe(app1.id)
    await fails(dev, 'POST', '/hr/applications', { portfolioId: p.id, commandId: randomUUID() }, 409, 'portfolio_closed')
    // The portfolio is frozen: submitted, no longer editable, the snapshot unchanged by anything later.
    const frozen = await ok<Portfolio>(dev, 'GET', `/hr/portfolios/${p.id}`)
    expect(frozen).toMatchObject({ state: 'submitted', canEdit: false })
    const res = await upload(dev, `/hr/portfolios/${p.id}/evidence`, { name: 'x.txt', type: 'text/plain', data: Buffer.from('later') }, { title: 'ทีหลัง', workDate: today() })
    expect(res.statusCode).toBe(409)
    await fails(dev, 'POST', '/hr/portfolio', { cycleId: c.id, trackId: ids['T-OPS'], targetLevel: 1 }, 409, 'already_submitted')

    // The queues: the supervisor's team, HR readers; others 403/404.
    expect((await ok<ApplicationSummary[]>(sup, 'GET', `/hr/applications?cycleId=${c.id}&view=supervisor`)).map((x) => x.id)).toEqual([app1.id])
    expect(await ok<ApplicationSummary[]>(viewer, 'GET', `/hr/applications?cycleId=${c.id}&view=hr`)).toHaveLength(1)
    await fails(com2, 'GET', `/hr/applications?cycleId=${c.id}&view=supervisor`, undefined, 403)
    await fails(com, 'GET', `/hr/applications?cycleId=${c.id}&view=hr`, undefined, 403)
    await fails(dev2, 'GET', `/hr/applications/${app1.id}`, undefined, 404)
    await fails(com2, 'GET', `/hr/applications/${app1.id}`, undefined, 404)
    await fails(sup2, 'GET', `/hr/applications/${app1.id}`, undefined, 404)
    // M1: the committee reads nothing before the supervisor approves: not in its queue, 404 on the detail and the file.
    const fileItem = app1.evidence[0]!.id
    expect(await ok<ApplicationSummary[]>(com, 'GET', `/hr/applications?cycleId=${c.id}&view=committee`)).toEqual([])
    await fails(com, 'GET', `/hr/applications/${app1.id}`, undefined, 404)
    await fails(com, 'GET', `/hr/applications/${app1.id}/evidence/${fileItem}/file`, undefined, 404)
    // Who sees the scorer: the committee and HR admins; not the person, the supervisor or an HR viewer.
    expect((await ok<ApplicationDetail>(sup, 'GET', `/hr/applications/${app1.id}`)).score).toBeNull()
    expect((await ok<ApplicationDetail>(viewer, 'GET', `/hr/applications/${app1.id}`)).score).toBeNull()
    const db = await testDb()
    const reads = await db.select().from(hrAudit).where(and(eq(hrAudit.objectKind, 'assessment_application'), eq(hrAudit.action, 'view')))
    expect(reads.map((r) => r.actorId)).toEqual([viewer.id])
    expect(await db.select().from(hrAudit).where(and(eq(hrAudit.objectKind, 'assessment_application'), eq(hrAudit.action, 'view_list'), eq(hrAudit.actorId, sup.id)))).toHaveLength(0)

    // Stages in order: the committee waits for the supervisor.
    await fails(com, 'POST', `/hr/applications/${app1.id}/committee`, { decision: 'document_pass', reason: 'ครบ', commandId: randomUUID() }, 404)
    await fails(com, 'POST', `/hr/applications/${app1.id}/supervisor`, { decision: 'approve', commandId: randomUUID() }, 404)
    await fails(sup, 'POST', `/hr/applications/${app1.id}/supervisor`, { decision: 'return', reason: '', commandId: randomUUID() }, 409, 'reason_required')
    // A return reopens the portfolio; the resubmission is a new snapshot of the same application.
    await ok(sup, 'POST', `/hr/applications/${app1.id}/supervisor`, { decision: 'return', reason: 'เพิ่มหลักฐานการทบทวนโค้ด', commandId: randomUUID() })
    const reopened = await ok<Portfolio>(dev, 'GET', `/hr/portfolios/${p.id}`)
    expect(reopened).toMatchObject({ state: 'open', canEdit: true })
    const e3 = await addFile(dev, p.id, 'บันทึกการทบทวนโค้ด')
    await ok(dev, 'POST', `/hr/evidence/${e3.id}/links`, { criterionId: criterion(p, 'K2-3').id })
    const again = await submit(dev, p.id)
    expect(again.id).toBe(app1.id)
    expect(again.snapshotHash).not.toBe(app1.snapshotHash)
    expect(again.decisions.map((d) => [d.stage, d.decision])).toEqual([
      ['submit', 'submitted'],
      ['supervisor', 'return'],
      ['submit', 'resubmitted'],
    ])
    // The snapshot changes only on a resubmission (a trigger), and an application is never deleted.
    await refused(db.update(assessmentApplications).set({ snapshotHash: 'x' }).where(eq(assessmentApplications.id, app1.id)), /snapshot changes only/)
    await refused(db.delete(assessmentApplications).where(eq(assessmentApplications.id, app1.id)), /never deleted/)
    await refused(db.update(assessmentDecisions).set({ reason: 'x' }).where(eq(assessmentDecisions.applicationId, app1.id)), /append-only/)

    // A return is not the committee's to see either.
    await fails(com, 'GET', `/hr/applications/${app1.id}`, undefined, 404)

    // Manual scores need a reason and a manual-review criterion, within its maximum.
    await ok(sup, 'POST', `/hr/applications/${app1.id}/supervisor`, { decision: 'approve', commandId: randomUUID() })
    expect((await ok<ApplicationSummary[]>(com, 'GET', `/hr/applications?cycleId=${c.id}&view=committee`)).map((x) => x.id)).toEqual([app1.id])
    expect(await ok<ApplicationSummary[]>(com2, 'GET', `/hr/applications?cycleId=${c.id}&view=committee`)).toEqual([])
    const d = await ok<ApplicationDetail>(com, 'GET', `/hr/applications/${app1.id}`)
    expect(d.state).toBe('supervisor_approved')
    expect(d.score!.competencies.map((k) => [k.code, k.points, k.maxPoints, k.reaches])).toEqual([
      ['DEMO-C1', 1, 1, true],
      ['DEMO-C2', 2, 3, true],
    ])
    expect(d.score!.pendingManual).toBe(1)
    expect(d.can).toMatchObject({ committee: true, score: true, supervisor: false })
    expect((await db.select().from(hrAudit).where(and(eq(hrAudit.objectKind, 'assessment_application'), eq(hrAudit.action, 'view'), eq(hrAudit.actorId, com.id)))).length).toBeGreaterThan(0)

    const crits = d.score!.competencies.flatMap((k) => k.criteria)
    const k23 = crits.find((x) => x.code === 'K2-3')!
    await fails(com, 'POST', `/hr/applications/${app1.id}/scores`, { criterionId: k23.criterionId, points: 1, reason: '', commandId: randomUUID() }, 400)
    await fails(com, 'POST', `/hr/applications/${app1.id}/scores`, { criterionId: crits.find((x) => x.code === 'K2-1')!.criterionId, points: 1, reason: 'x', commandId: randomUUID() }, 409, 'not_manual_review')
    await fails(com, 'POST', `/hr/applications/${app1.id}/scores`, { criterionId: k23.criterionId, points: 5, reason: 'x', commandId: randomUUID() }, 409, 'above_max_points')
    await fails(com2, 'POST', `/hr/applications/${app1.id}/scores`, { criterionId: k23.criterionId, points: 1, reason: 'x', commandId: randomUUID() }, 404)
    await fails(com, 'POST', `/hr/applications/${app1.id}/committee`, { decision: 'document_pass', reason: 'ครบ', commandId: randomUUID() }, 409, 'manual_scores_pending')
    await ok(com, 'POST', `/hr/applications/${app1.id}/scores`, { criterionId: k23.criterionId, points: 1, reason: 'มีบันทึกการทบทวนโค้ด', commandId: randomUUID() })
    const passed = await ok<ApplicationDetail>(com, 'POST', `/hr/applications/${app1.id}/committee`, { decision: 'document_pass', reason: 'เอกสารครบตามเกณฑ์', commandId: randomUUID() })
    expect(passed.state).toBe('document_passed')
    expect(passed.score!.passes).toBe(true)
    // The person sees no committee scores, only the stages that are theirs to see.
    const own = await ok<ApplicationDetail>(dev, 'GET', `/hr/applications/${app1.id}`)
    expect(own.score).toBeNull()
    expect(own.decisions.some((x) => x.stage === 'manual_score' || x.stage === 'committee')).toBe(false)
    // M2: neither the person nor the supervisor learns the document decision before publication: queue, detail, mine.
    const leaks = (x: unknown) => /document_(passed|failed)|supervisor_approved|document_pass|document_fail/.test(JSON.stringify(x))
    const views = [
      own,
      await ok<ApplicationDetail>(sup, 'GET', `/hr/applications/${app1.id}`),
      await ok<ApplicationSummary[]>(sup, 'GET', `/hr/applications?cycleId=${c.id}&view=supervisor`),
      await ok<MyAssessment>(dev, 'GET', `/hr/assessment/mine?cycleId=${c.id}`),
    ]
    for (const v of views) expect(leaks(v)).toBe(false)
    expect(own.state).toBe('in_review')
    expect(own.examGroupId).toBeNull()
    // HR readers see it as it is.
    expect((await ok<ApplicationDetail>(viewer, 'GET', `/hr/applications/${app1.id}`)).state).toBe('document_passed')
  })

  it('runs exams with drafts only for the committee and HR admins, publishes citing the meeting, and corrects with a reason', async () => {
    const c = await cycle()
    await approvedPlan(c.id)
    const a1 = await submit(dev, (await fullPortfolio(dev, c.id)).id)
    const a2 = await submit(dev2, (await fullPortfolio(dev2, c.id)).id)

    // HR admins set up the group; the configuration publishes only with weights totalling 100.
    await fails(com, 'POST', '/hr/exam-groups', { cycleId: c.id, trackGroup: 'G1', mode: 'oral', title: 'สอบ G1' }, 403)
    await fails(hr, 'POST', '/hr/exam-groups', { cycleId: c.id, trackGroup: 'NOPE', mode: 'oral', title: 'x' }, 409, 'unknown_track_group')
    let g = await ok<ExamGroup>(hr, 'POST', '/hr/exam-groups', { cycleId: c.id, trackGroup: 'G1', mode: 'oral', title: 'สอบสัมภาษณ์ G1' })
    g = await ok<ExamGroup>(hr, 'PUT', `/hr/exam-groups/${g.id}/draft`, { ...examConfig, components: examConfig.components.map((x) => ({ ...x, weight: 33.33 })) })
    await fails(hr, 'POST', `/hr/exam-groups/${g.id}/publish`, {}, 409, 'weights_not_100')
    // More than two decimals is refused, never rounded (L3); a maximum is at least 0.01.
    for (const bad of [
      { ...examConfig, components: [{ ...examConfig.components[0]!, weight: 33.333 }, ...examConfig.components.slice(1)] },
      { ...examConfig, components: [{ ...examConfig.components[0]!, maxScore: 0.001 }, ...examConfig.components.slice(1)] },
      { ...examConfig, components: [{ ...examConfig.components[0]!, maxScore: 0 }, ...examConfig.components.slice(1)] },
      { ...examConfig, passRules: { '2': { minTotal: 59.995, operator: '>=' } } },
    ])
      await fails(hr, 'PUT', `/hr/exam-groups/${g.id}/draft`, bad, 400)
    g = await ok<ExamGroup>(hr, 'PUT', `/hr/exam-groups/${g.id}/draft`, examConfig)
    g = await ok<ExamGroup>(hr, 'POST', `/hr/exam-groups/${g.id}/publish`, { reason: 'ประกาศเกณฑ์สอบ' })
    expect(g.config).toMatchObject({ version: 1, passRules: { '2': { minTotal: 60, operator: '>=' } } })
    expect(g.draft).toBeNull()
    const db = await testDb()
    await refused(db.update(examConfigs).set({ reason: 'x' }).where(eq(examConfigs.id, g.config!.id)), /never changes/)
    await refused(db.update(examComponents).set({ weight: '50.00' }).where(eq(examComponents.configId, g.config!.id)), /never change/)
    g = await ok<ExamGroup>(hr, 'POST', `/hr/exam-groups/${g.id}/sessions`, { startsAt: '2027-08-01T09:00:00+07:00', endsAt: '2027-08-01T12:00:00+07:00', place: 'ห้องประชุม 2' })

    // Only applications that passed the document review go in.
    await fails(hr, 'POST', `/hr/exam-groups/${g.id}/candidates`, { applicationId: a1.id }, 409, 'not_document_passed')
    await toExam(a1.id, g.id)
    await toExam(a2.id, g.id)
    await ok(hr, 'POST', `/hr/exam-groups/${g.id}/candidates`, { applicationId: a1.id, sessionId: g.sessions[0]!.id })

    // Scores: the committee of the group enters drafts; nobody else reaches them.
    await fails(com2, 'PUT', `/hr/applications/${a1.id}/exam-scores`, scoresFor(g, [70, 70, 70]), 404)
    await fails(hr, 'PUT', `/hr/applications/${a1.id}/exam-scores`, scoresFor(g, [70, 70, 70]), 403)
    await fails(com, 'PUT', `/hr/applications/${a1.id}/exam-scores`, scoresFor(g, [170, 70, 70]), 409, 'above_max_score')
    await ok(com, 'PUT', `/hr/applications/${a1.id}/exam-scores`, scoresFor(g, [70, 70, 70]))
    await ok(com, 'PUT', `/hr/applications/${a2.id}/exam-scores`, scoresFor(g, [60, 60, 59]))
    for (const who of [dev, sup, viewer, com2]) await fails(who, 'GET', `/hr/exam-groups/${g.id}`, undefined, 404)
    await fails(viewer, 'GET', `/hr/exam-groups?cycleId=${c.id}`, undefined, 403)
    const comView = await ok<ExamGroup>(com, 'GET', `/hr/exam-groups/${g.id}`)
    expect(comView.candidates.find((x) => x.applicationId === a1.id)).toMatchObject({ total: '70.00', passes: true, finalized: false })
    expect(comView.candidates.find((x) => x.applicationId === a2.id)).toMatchObject({ total: '59.66', passes: false })
    expect(comView.draft).toBeNull()
    // The person sees the published rules and their session, never a score before publication.
    const mine = await ok<MyAssessment>(dev, 'GET', `/hr/assessment/mine?cycleId=${c.id}`)
    expect(mine.exam).toMatchObject({ group: 'สอบสัมภาษณ์ G1', mode: 'oral', session: { place: 'ห้องประชุม 2' } })
    expect(JSON.stringify(mine)).not.toMatch(/"scores"|"total"|candidates/)
    await fails(dev, 'GET', `/hr/applications/${a1.id}`, undefined, 200)

    // Finalize: every component scored, then never changed.
    await fails(com, 'POST', `/hr/applications/${a1.id}/exam-finalize`, { absent: true, commandId: randomUUID() }, 409, 'reason_required')
    await ok(com, 'POST', `/hr/applications/${a1.id}/exam-finalize`, { commandId: randomUUID() })
    await ok(com, 'POST', `/hr/applications/${a2.id}/exam-finalize`, { commandId: randomUUID() })
    await fails(com, 'PUT', `/hr/applications/${a1.id}/exam-scores`, scoresFor(g, [80, 80, 80]), 409, 'exam_closed')
    await refused(db.update(examScores).set({ score: '99.00' }).where(eq(examScores.applicationId, a1.id)), /final exam score never changes/)

    // Publication: HR admins, citing a meeting that took place.
    const pub = await ok<Publishable[]>(hr, 'GET', `/hr/publishable?cycleId=${c.id}`)
    expect(pub.map((x) => [x.name, x.outcome, x.levelAwarded, x.examTotal])).toEqual([
      ['dev', 'passed', 2, '70.00'],
      ['dev2', 'failed', null, '59.66'],
    ])
    await fails(viewer, 'GET', `/hr/publishable?cycleId=${c.id}`, undefined, 403)
    const future = await meeting('ประชุมคณะกรรมการ (ยังไม่ถึง)', new Date(Date.now() + 86_400_000), 'scheduled')
    const cancelled = await meeting('ประชุมที่ยกเลิก', new Date(Date.now() - 86_400_000), 'cancelled')
    // L1: the meeting is the cycle's: held after the applications it approves, and cited by no other cycle.
    const early = await meeting('ประชุมก่อนรับใบสมัคร', new Date(Date.now() - 86_400_000))
    await fails(hr, 'POST', '/hr/publications', { cycleId: c.id, agendaId: early, applicationIds: [a1.id, a2.id], commandId: randomUUID() }, 409, 'meeting_before_applications')
    const held = await meeting('ประชุมคณะกรรมการรับรองผล ครั้งที่ 1', new Date())
    for (const agendaId of [future, cancelled]) await fails(hr, 'POST', '/hr/publications', { cycleId: c.id, agendaId, applicationIds: [a1.id, a2.id], commandId: randomUUID() }, 409, 'meeting_not_held')
    await fails(com, 'POST', '/hr/publications', { cycleId: c.id, agendaId: held, applicationIds: [a1.id], commandId: randomUUID() }, 403)
    await ok(hr, 'POST', '/hr/publications', { cycleId: c.id, agendaId: held, applicationIds: [a1.id, a2.id], reason: 'ตามมติที่ประชุม', commandId: randomUUID() })
    await fails(hr, 'POST', '/hr/publications', { cycleId: c.id, agendaId: held, applicationIds: [a1.id], commandId: randomUUID() }, 409, 'not_publishable')

    // The person sees the result; a pass is a certification the publisher recorded, unverified until another HR admin looks (four eyes).
    const done = await ok<MyAssessment>(dev, 'GET', `/hr/assessment/mine?cycleId=${c.id}`)
    expect(done.results).toEqual([expect.objectContaining({ outcome: 'passed', levelAwarded: 2, examTotal: '70.00', meetingTitle: 'ประชุมคณะกรรมการรับรองผล ครั้งที่ 1', correction: false })])
    const [cert] = await db.select().from(certifications).where(eq(certifications.staffId, ids.dev!))
    expect(cert).toMatchObject({ level: 2, basis: 'exam', verified: false, createdBy: hr.id, effectiveFrom: '2027-10-01', expiresOn: null })
    expect(cert!.publicationId).toBeTruthy()
    await fails(hr, 'POST', `/hr/certifications/${cert!.id}/verify`, { reason: 'ตรวจแล้วตรงกับมติที่ประชุม' }, 403, 'four_eyes')
    await ok(hr2, 'POST', `/hr/certifications/${cert!.id}/verify`, { reason: '' }, 204)
    // Results and publications never change (triggers).
    await refused(db.update(assessmentResults).set({ outcome: 'failed' }).where(eq(assessmentResults.applicationId, a1.id)), /append-only/)
    await refused(db.update(resultPublications).set({ reason: 'x' }), /append-only/)
    await refused(db.update(assessmentApplications).set({ examAbsent: true }).where(eq(assessmentApplications.id, a1.id)), /published application no longer changes/)

    // A correction: a new publication with a reason, recomputed by the rules; the pass's certification is revoked.
    await fails(hr, 'POST', '/hr/corrections', { agendaId: held, applicationId: a1.id, reason: '', commandId: randomUUID() }, 400)
    await fails(hr, 'POST', '/hr/corrections', { agendaId: held, applicationId: a1.id, reason: 'ไม่มีอะไรเปลี่ยน', commandId: randomUUID() }, 409, 'no_change')
    await fails(hr, 'POST', '/hr/corrections', { agendaId: early, applicationId: a1.id, reason: 'บันทึกคะแนนข้อเขียนผิด', scores: scoresFor(g, [40, 70, 70]).scores, commandId: randomUUID() }, 409, 'meeting_before_applications')
    // A meeting another cycle's publication cites is not this cycle's.
    const [elsewhere] = await db.insert(resultPublications).values({ cycleId: (await cycle('รอบอื่น 2571', 2028)).id, agendaId: early, meetingTitle: 'x', meetingAt: new Date(Date.now() - 86_400_000), publishedBy: hr.id, publishedByName: 'hr', reason: 'x' }).returning()
    expect(elsewhere).toBeTruthy()
    await fails(hr, 'POST', '/hr/corrections', { agendaId: early, applicationId: a1.id, reason: 'x', scores: scoresFor(g, [40, 70, 70]).scores, commandId: randomUUID() }, 409, 'meeting_of_another_cycle')
    const fix = await meeting('ประชุมคณะกรรมการ ครั้งที่ 2 (แก้ไขผล)', new Date())
    await ok(hr, 'POST', '/hr/corrections', { agendaId: fix, applicationId: a1.id, reason: 'บันทึกคะแนนข้อเขียนผิด', scores: scoresFor(g, [40, 70, 70]).scores, commandId: randomUUID() })
    // A correction that changes the outcome tells every other HR admin, not the one who made it (L1).
    const told = async (who: Who) => (await db.execute<{ title: string }>(sql`select title from notifications where person_id = ${who.id} and title like 'แก้ไขผลการประเมินของ%'`)).length
    expect(await told(hr2)).toBe(1)
    expect(await told(hr)).toBe(0)
    const after = await ok<MyAssessment>(dev, 'GET', `/hr/assessment/mine?cycleId=${c.id}`)
    expect(after.results).toEqual([expect.objectContaining({ outcome: 'failed', levelAwarded: null, correction: true, reason: 'บันทึกคะแนนข้อเขียนผิด' })])
    const certs = await ok<{ certifications: Certification[] }>(dev, 'GET', `/hr/staff/${ids.dev}/certifications`)
    expect(certs.certifications).toEqual([])
    const pubs = await ok<Publication[]>(viewer, 'GET', `/hr/publications?cycleId=${c.id}`)
    expect(pubs).toHaveLength(2)
    expect(pubs[1]).toMatchObject({ correctsId: pubs[0]!.id, reason: 'บันทึกคะแนนข้อเขียนผิด' })
    // Corrected back to a pass: a new certification, unverified again.
    await ok(hr, 'POST', '/hr/corrections', { agendaId: fix, applicationId: a1.id, reason: 'คะแนนข้อเขียนที่ถูกต้องคือ 70', scores: scoresFor(g, [70, 70, 70]).scores, commandId: randomUUID() })
    const now = await db.select().from(certifications).where(eq(certifications.staffId, ids.dev!))
    expect(now).toHaveLength(2)
    expect((await ok<{ certifications: Certification[] }>(dev, 'GET', `/hr/staff/${ids.dev}/certifications`)).certifications).toEqual([expect.objectContaining({ level: 2, verified: false })])
    const notes = await db.execute<{ kind: string }>(sql`select kind from notifications where person_id = ${dev.id} and kind = 'hr_result'`)
    expect(notes).toHaveLength(3)
  })

  it('records committee reads by the supervisor of record and flags their committee steps (L2)', async () => {
    const c = await cycle()
    await approvedPlan(c.id)
    const a1 = await submit(dev, (await fullPortfolio(dev, c.id)).id)
    // sup supervises dev and also sits on the G1 committee.
    await ok(hr, 'POST', '/hr/grants', { personId: sup.id, grant: 'committee', scope: 'G1' }, 201)
    const db = await testDb()
    const reads = async () => (await db.select().from(hrAudit).where(and(eq(hrAudit.action, 'view'), eq(hrAudit.actorId, sup.id), eq(hrAudit.objectKind, 'assessment_application')))).length
    // As the supervisor alone (before approval, no committee role yet): not recorded.
    await ok<ApplicationDetail>(sup, 'GET', `/hr/applications/${a1.id}`)
    expect(await reads()).toBe(0)
    // The approval's answer is already a committee read (sup now holds both roles): recorded.
    await ok(sup, 'POST', `/hr/applications/${a1.id}/supervisor`, { decision: 'approve', commandId: randomUUID() })
    expect(await reads()).toBe(1)
    const d = await ok<ApplicationDetail>(sup, 'GET', `/hr/applications/${a1.id}`)
    expect(d.state).toBe('supervisor_approved')
    expect(await reads()).toBe(2)
    const res = await call(sup, 'GET', `/hr/applications/${a1.id}/evidence/${d.evidence[0]!.id}/file`)
    expect(res.statusCode).toBe(200)
    expect((await db.select().from(hrAudit).where(and(eq(hrAudit.action, 'view'), eq(hrAudit.actorId, sup.id), eq(hrAudit.objectKind, 'evidence_file')))).length).toBe(1)
    const k23 = d.score!.competencies.flatMap((k) => k.criteria).find((x) => x.code === 'K2-3')!
    await ok(sup, 'POST', `/hr/applications/${a1.id}/scores`, { criterionId: k23.criterionId, points: 1, reason: 'ทบทวนโค้ดของทีม', commandId: randomUUID() })
    await ok(sup, 'POST', `/hr/applications/${a1.id}/committee`, { decision: 'document_pass', reason: 'ครบตามเกณฑ์', commandId: randomUUID() })
    const seen = await ok<ApplicationDetail>(com, 'GET', `/hr/applications/${a1.id}`)
    expect(seen.decisions.filter((x) => x.alsoSupervisor).map((x) => x.stage)).toEqual(['manual_score', 'committee'])
    expect(seen.decisions.find((x) => x.stage === 'supervisor')!.alsoSupervisor).toBe(false)
  })

  it('keeps dual roles apart: nobody reviews, scores or publishes their own application', async () => {
    const c = await cycle()
    await approvedPlan(c.id)
    const a1 = await submit(dev, (await fullPortfolio(dev, c.id)).id)
    // dev also sits on the G1 committee and is an HR admin.
    await ok(hr, 'POST', '/hr/grants', { personId: dev.id, grant: 'committee', scope: 'G1' }, 201)
    await ok(hr, 'POST', '/hr/grants', { personId: dev.id, grant: 'hr_admin' }, 201)
    expect(await ok<ApplicationSummary[]>(dev, 'GET', `/hr/applications?cycleId=${c.id}&view=committee`)).toEqual([])
    expect(await ok<ApplicationSummary[]>(dev, 'GET', `/hr/applications?cycleId=${c.id}&view=hr`)).toEqual([])
    const own = await ok<ApplicationDetail>(dev, 'GET', `/hr/applications/${a1.id}`)
    expect(own.score).toBeNull()
    expect(own.can).toMatchObject({ supervisor: false, committee: false, score: false })
    await fails(dev, 'POST', `/hr/applications/${a1.id}/supervisor`, { decision: 'approve', reason: 'แทนหัวหน้า', commandId: randomUUID() }, 403, 'own_application')
    await ok(sup, 'POST', `/hr/applications/${a1.id}/supervisor`, { decision: 'approve', commandId: randomUUID() })
    const k23 = (await ok<ApplicationDetail>(com, 'GET', `/hr/applications/${a1.id}`)).score!.competencies.flatMap((k) => k.criteria).find((x) => x.code === 'K2-3')!
    await fails(dev, 'POST', `/hr/applications/${a1.id}/scores`, { criterionId: k23.criterionId, points: 1, reason: 'ของฉันเอง', commandId: randomUUID() }, 403, 'own_application')
    await fails(dev, 'POST', `/hr/applications/${a1.id}/committee`, { decision: 'document_pass', reason: 'ของฉันเอง', commandId: randomUUID() }, 403, 'own_application')
    await ok(com, 'POST', `/hr/applications/${a1.id}/scores`, { criterionId: k23.criterionId, points: 1, reason: 'มีบันทึก', commandId: randomUUID() })
    await ok(com, 'POST', `/hr/applications/${a1.id}/committee`, { decision: 'document_pass', reason: 'ครบ', commandId: randomUUID() })
    let g = await ok<ExamGroup>(hr, 'POST', '/hr/exam-groups', { cycleId: c.id, trackGroup: 'G1', mode: 'computer', title: 'สอบ G1' })
    await ok(hr, 'PUT', `/hr/exam-groups/${g.id}/draft`, examConfig)
    g = await ok<ExamGroup>(hr, 'POST', `/hr/exam-groups/${g.id}/publish`, {})
    await fails(dev, 'POST', `/hr/exam-groups/${g.id}/candidates`, { applicationId: a1.id }, 403, 'own_application')
    await ok(hr, 'POST', `/hr/exam-groups/${g.id}/candidates`, { applicationId: a1.id })
    await fails(dev, 'PUT', `/hr/applications/${a1.id}/exam-scores`, scoresFor(g, [90, 90, 90]), 403, 'own_application')
    await ok(com, 'PUT', `/hr/applications/${a1.id}/exam-scores`, scoresFor(g, [70, 70, 70]))
    // dev's own scores never reach dev through the committee's view.
    const view = await ok<ExamGroup>(dev, 'GET', `/hr/exam-groups/${g.id}`)
    expect(view.candidates[0]).toMatchObject({ scores: [], total: null })
    await ok(com, 'POST', `/hr/applications/${a1.id}/exam-finalize`, { commandId: randomUUID() })
    expect(await ok<Publishable[]>(dev, 'GET', `/hr/publishable?cycleId=${c.id}`)).toEqual([])
    const held = await meeting('ประชุมรับรองผล', new Date())
    await fails(dev, 'POST', '/hr/publications', { cycleId: c.id, agendaId: held, applicationIds: [a1.id], commandId: randomUUID() }, 403, 'own_application')
    await ok(hr, 'POST', '/hr/publications', { cycleId: c.id, agendaId: held, applicationIds: [a1.id], commandId: randomUUID() })
    await fails(dev, 'POST', '/hr/corrections', { agendaId: held, applicationId: a1.id, reason: 'ขอแก้', absent: true, commandId: randomUUID() }, 403, 'own_application')
  })

  it('auto-submits what is still open after the cut-off, but not a withdrawal, and lets the person withdraw before review', async () => {
    const c = await cycle()
    await approvedPlan(c.id)
    const p1 = await fullPortfolio(dev, c.id)
    const a1 = await submit(dev, p1.id)
    await ok(dev, 'POST', `/hr/applications/${a1.id}/withdraw`, {})
    expect((await ok<Portfolio>(dev, 'GET', `/hr/portfolios/${p1.id}`)).state).toBe('open')
    await fullPortfolio(dev2, c.id)
    // Before the cut-off nothing happens; after it, dev2's open portfolio is submitted as it stands.
    expect(await autoSubmit(app.deps, addDays(today(), 30))).toBe(0)
    expect(await autoSubmit(app.deps, addDays(today(), 31))).toBe(1)
    const db = await testDb()
    const rows = await db.select().from(assessmentApplications).where(eq(assessmentApplications.cycleId, c.id))
    const auto = rows.find((r) => r.staffId === ids.dev2)!
    expect(auto).toMatchObject({ state: 'submitted', autoSubmitted: true, submittedBy: null })
    expect(rows.filter((r) => r.staffId === ids.dev).map((r) => r.state)).toEqual(['withdrawn'])
    expect(await autoSubmit(app.deps, addDays(today(), 32))).toBe(0)
    const mine = await ok<MyAssessment>(dev2, 'GET', `/hr/assessment/mine?cycleId=${c.id}`)
    expect(mine.application).toMatchObject({ autoSubmitted: true, decisions: [expect.objectContaining({ decision: 'auto_submitted', actorRole: 'system' })] })
    // Once the supervisor decides, no withdrawal.
    await ok(sup, 'POST', `/hr/applications/${auto.id}/supervisor`, { decision: 'approve', commandId: randomUUID() })
    await fails(dev2, 'POST', `/hr/applications/${auto.id}/withdraw`, {}, 409, 'already_reviewed')
  })

  it('rolls over once: step-down, carry-forward with a mandatory sitting, then the eligibility list and the dashboard', async () => {
    // dev2 holds level 3 (verified, four eyes); other holds level 2 and does not sit.
    for (const [who, level] of [['dev2', 3], ['other', 2]] as const) {
      const cert = await ok<Certification>(hr, 'POST', '/hr/certifications', { staffId: ids[who], trackId: ids['T-DEV'], level, effectiveFrom: '2025-10-01', basis: 'exam', reason: 'ผลสอบเดิม', commandId: randomUUID() }, 201)
      await ok(hr2, 'POST', `/hr/certifications/${cert.id}/verify`, { reason: '' }, 204)
    }
    const c = await cycle()
    await approvedPlan(c.id)
    const a1 = await submit(dev, (await fullPortfolio(dev, c.id)).id)
    const a2 = await submit(dev2, (await fullPortfolio(dev2, c.id)).id)
    expect(a2.kind).toBe('maintain')
    const next = await cycle('รอบถัดไป 2571', 2028)
    await fails(hr, 'POST', `/hr/cycles/${c.id}/rollover`, { toCycleId: next.id, reason: 'ปิดรอบ', commandId: randomUUID() }, 409, 'unpublished_applications')
    let g = await ok<ExamGroup>(hr, 'POST', '/hr/exam-groups', { cycleId: c.id, trackGroup: 'G1', mode: 'pitching', title: 'นำเสนอผลงาน G1' })
    await ok(hr, 'PUT', `/hr/exam-groups/${g.id}/draft`, examConfig)
    g = await ok<ExamGroup>(hr, 'POST', `/hr/exam-groups/${g.id}/publish`, {})
    for (const [a, s] of [[a1, [70, 70, 70]], [a2, [40, 40, 40]]] as const) {
      await toExam(a.id, g.id)
      await ok(com, 'PUT', `/hr/applications/${a.id}/exam-scores`, scoresFor(g, [...s]))
      await ok(com, 'POST', `/hr/applications/${a.id}/exam-finalize`, { commandId: randomUUID() })
    }
    const held = await meeting('ประชุมรับรองผล', new Date())
    await ok(hr, 'POST', '/hr/publications', { cycleId: c.id, agendaId: held, applicationIds: [a1.id, a2.id], commandId: randomUUID() })

    const preview = await ok<Rollover>(hr, 'GET', `/hr/cycles/${c.id}/rollover`)
    expect(preview.id).toBeNull()
    expect(preview.rows.map((r) => [r.name, r.outcome, r.fromLevel, r.toLevel, r.mandatory])).toEqual([
      ['dev', 'certified', null, 2, false],
      ['dev2', 'stepped_down', 3, 2, false],
      ['other', 'carried_forward', 2, 2, true],
    ])
    await fails(viewer, 'GET', `/hr/cycles/${c.id}/rollover`, undefined, 403)
    await fails(hr, 'POST', `/hr/cycles/${c.id}/rollover`, { toCycleId: c.id, reason: 'ปิดรอบ', commandId: randomUUID() }, 409, 'not_a_later_cycle')
    const done = await ok<Rollover>(hr, 'POST', `/hr/cycles/${c.id}/rollover`, { toCycleId: next.id, reason: 'ปิดรอบตามนโยบาย', commandId: randomUUID() })
    expect(done).toMatchObject({ toCycleId: next.id, reason: 'ปิดรอบตามนโยบาย', effectiveFrom: '2027-10-01' })
    await fails(hr, 'POST', `/hr/cycles/${c.id}/rollover`, { toCycleId: next.id, reason: 'อีกครั้ง', commandId: randomUUID() }, 409, 'already_rolled_over')
    const db = await testDb()
    const [step] = await db.select().from(certifications).where(and(eq(certifications.staffId, ids.dev2!), eq(certifications.basis, 'step_down')))
    expect(step).toMatchObject({ level: 2, verified: false, createdBy: hr.id, effectiveFrom: '2027-10-01' })
    expect(await db.select().from(mandatorySittings).where(eq(mandatorySittings.cycleId, next.id))).toEqual([expect.objectContaining({ staffId: ids.other })])
    // In the next cycle, other's application is a mandatory sitting.
    expect((await ok<MyAssessment>(other, 'GET', `/hr/assessment/mine?cycleId=${next.id}`)).mandatory).toBe(true)

    // Eligibility (D14): HR readers only, recorded as an export, and no amounts.
    await fails(sup, 'GET', `/hr/reports/eligibility?cycleId=${c.id}`, undefined, 403)
    const list = await ok<EligibilityRow[]>(viewer, 'GET', `/hr/reports/eligibility?cycleId=${c.id}`)
    // L1: whether the certification behind each row is verified yet.
    expect(list.map((r) => [r.name, r.trackCode, r.level, r.reason, r.verification])).toEqual([['dev', 'T-DEV', 2, 'passed', 'pending']])
    expect(JSON.stringify(list)).not.toMatch(/amount|baht|salary|pay/i)
    const csv = await call(viewer, 'GET', `/hr/reports/eligibility?cycleId=${c.id}&format=csv`)
    expect(csv.headers['content-type']).toMatch(/text\/csv/)
    expect(csv.body).toContain('"400008","dev"')
    expect(csv.body.split('\r\n')[0]).toMatch(/,verification$/)
    expect(csv.body).toMatch(/"pending"\r\n/)
    const [devCert] = await db.select().from(certifications).where(and(eq(certifications.staffId, ids.dev!), eq(certifications.basis, 'exam')))
    await ok(hr2, 'POST', `/hr/certifications/${devCert!.id}/verify`, { reason: '' }, 204)
    expect((await ok<EligibilityRow[]>(viewer, 'GET', `/hr/reports/eligibility?cycleId=${c.id}`))[0]!.verification).toBe('verified')
    expect((await db.select().from(hrAudit).where(and(eq(hrAudit.action, 'export'), eq(hrAudit.objectKind, 'eligibility')))).length).toBe(3)

    // The dashboard: small cells hidden from all but HR admins.
    const team = await ok<Dashboard>(sup, 'GET', `/hr/reports/dashboard?cycleId=${c.id}`)
    expect(team).toMatchObject({ scope: 'team', cells: [{ trackCode: 'T-DEV', expectedLevel: 2, people: null, atExpected: null, hidden: true }] })
    const all = await ok<Dashboard>(hr, 'GET', `/hr/reports/dashboard?cycleId=${c.id}`)
    expect(all.cells[0]).toMatchObject({ people: 2, hidden: false })
    expect((await ok<Dashboard>(com, 'GET', `/hr/reports/dashboard?cycleId=${c.id}`)).scope).toBe('committee')
    await fails(dev, 'GET', `/hr/reports/dashboard?cycleId=${c.id}`, undefined, 403)
  })

  it('refuses an extraction when the queue is full (503, retry-after) or the person already waits (429), storing nothing', async () => {
    const c = await cycle()
    await approvedPlan(c.id)
    const p = (await ok<MyPortfolio>(dev, 'POST', '/hr/portfolio', { cycleId: c.id, trackId: ids['T-DEV'], targetLevel: 2 })).portfolio!
    const pdf = { name: 'ผลงาน.pdf', type: 'application/pdf', data: makePdf('Report') }
    const fields = { title: 'รายงาน', workDate: addDays(today(), -3) }
    const saved = { ...SANDBOX }
    try {
      SANDBOX.concurrency = 0
      SANDBOX.maxWaiting = SANDBOX.reservedUnowned
      const busy = await upload(dev, `/hr/portfolios/${p.id}/evidence`, pdf, fields)
      expect(busy.statusCode, busy.body).toBe(503)
      expect(busy.headers['retry-after']).toBe('15')
      expect(busy.json()).toMatchObject({ error: 'extraction_busy', reason: 'busy' })
      SANDBOX.maxWaiting = saved.maxWaiting
      const first = upload(dev, `/hr/portfolios/${p.id}/evidence`, pdf, fields)
      await new Promise((r) => setTimeout(r, 50))
      const again = await upload(dev, `/hr/portfolios/${p.id}/evidence`, pdf, fields)
      expect(again.statusCode, again.body).toBe(429)
      expect(again.json()).toMatchObject({ error: 'extraction_busy', reason: 'owner_busy' })
      SANDBOX.concurrency = saved.concurrency
      // Someone else's extraction starts the queue again; the waiting upload then goes through.
      const p2 = (await ok<MyPortfolio>(dev2, 'POST', '/hr/portfolio', { cycleId: c.id, trackId: ids['T-DEV'], targetLevel: 2 })).portfolio!
      expect((await upload(dev2, `/hr/portfolios/${p2.id}/evidence`, pdf, fields)).statusCode).toBe(201)
      expect((await first).statusCode).toBe(201)
    } finally {
      Object.assign(SANDBOX, saved)
    }
    expect((await ok<Portfolio>(dev, 'GET', `/hr/portfolios/${p.id}`)).evidence).toHaveLength(1)
  })
})

describe('migration 0090 on existing data (L6)', () => {
  it('stops with a clear message when a hand-written committee grant has no track group, and passes otherwise', async () => {
    const file = readFileSync(new URL('../drizzle/0090_staff_assessment.sql', import.meta.url), 'utf8')
    const block = file.slice(file.indexOf('DO $$'), file.indexOf('END $$;') + 'END $$;'.length)
    expect(block).toMatch(/RAISE EXCEPTION/)
    expect(file).toContain('ADD CONSTRAINT "hr_grants_scope_check" CHECK (("hr_grants"."grant" = \'committee\') = ("hr_grants"."scope" is not null)) NOT VALID')
    expect(file).toContain('VALIDATE CONSTRAINT "hr_grants_scope_check"')
    const db = await testDb()
    await resetDb(db)
    // Clean data: the check passes.
    await db.execute(sql.raw(block))
    // A committee row without a scope, as only hand-written SQL could leave it before 1.77.0: refused by name.
    const [p] = await db.execute<{ id: string }>(sql`insert into people (keycloak_sub, username, display_name) values ('l6', 'l6', 'l6') returning id`)
    const err = (await db
      .transaction(async (tx) => {
        await tx.execute(sql`alter table hr_grants drop constraint hr_grants_scope_check`)
        await tx.execute(sql`insert into hr_grants (person_id, "grant") values (${p!.id}, 'committee')`)
        await tx.execute(sql.raw(block))
        throw new Error('the check did not stop the migration')
      })
      .catch((e: unknown) => e)) as Error & { cause?: Error }
    expect(err.cause?.message ?? err.message).toMatch(/yoda 1\.77\.0: 1 committee grant\(s\) in hr_grants have no track group/)
    const [still] = await db.execute<{ n: number }>(sql`select count(*)::int as n from pg_constraint where conname = 'hr_grants_scope_check'`)
    expect(still!.n).toBe(1)
  })
})
