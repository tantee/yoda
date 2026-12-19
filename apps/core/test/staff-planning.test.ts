import type {
  CatalogueImportResult,
  Certification,
  Cycle,
  CycleDetail,
  CutoverResult,
  Expectation,
  HrAiState,
  HrMe,
  Idp,
  IdpAiResult,
  LegacyResult,
  MyCompetency,
  PersonalGoal,
  PlanningContext,
  PlanSummary,
  RubricVersion,
  SkillSummary,
  StaffDetail,
  StaffImportResult,
  TeamPlan,
} from '@yoda/shared'
import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accountCredentialSets, certificationReverifications, certifications, expectations, hrAudit, legacyResults, notifications, people } from '../src/db/schema.js'
import { certStatus, expiryFor, fiscalYearOf, needsReverification, summaryOf } from '../src/staff/certification.js'
import { bangkokDate } from '../src/status/health.js'
import { addDays } from '../src/timesheet/service.js'
import { resetDb, testDb, linkOwnRecord } from './helpers.js'
import { signToken } from './jwt.js'
import { auth, login, makeApp, type Who } from './support.js'

/**
 * บุคลากรและสมรรถนะ, phase 3 (docs/design/staff-management-proposal.md §6.3, §7.1, §9, §10, §12): team plans,
 * expectations, goals, IDPs, certification status and the cut-over import, per role; versioning, locks and receipts;
 * the HR AI guards on the IDP draft. Every catalogue and person here is synthetic (D11).
 */

let app: FastifyInstance
let boss: Who // Yoda administrator, no HR grant
let hr: Who // HR admin
let viewer: Who // HR viewer
let sup: Who // supervisor of dev and dev2
let sup2: Who // supervisor of other
let dev: Who
let dev2: Who
let other: Who
let nurse: Who // requester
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

const BUNDLE = {
  competencies: [
    { code: 'DEMO-C1', titleTh: 'การวิเคราะห์ความต้องการ' },
    { code: 'DEMO-C2', titleTh: 'การพัฒนาซอฟต์แวร์' },
  ],
  tracks: [
    { code: 'T-DEV', nameTh: 'นักพัฒนาระบบ', groupCode: 'G1', maxLevel: 4 },
    { code: 'T-OPS', nameTh: 'ผู้ดูแลระบบ', groupCode: 'G1', maxLevel: 3 },
  ],
  rubric: {
    label: 'เกณฑ์ทดลอง 1',
    requirements: [
      { trackCode: 'T-DEV', competencyCode: 'DEMO-C2', careerLevel: 2, requiredLevel: 2 },
      { trackCode: 'T-DEV', competencyCode: 'DEMO-C1', careerLevel: 2, requiredLevel: 1 },
      { trackCode: 'T-DEV', competencyCode: 'DEMO-C1', careerLevel: 3, requiredLevel: 0 },
    ],
  },
  policy: { label: 'นโยบายทดลอง', rules: { validityYears: { '1': null, '2': null, '3': 2, '4': 2 }, renewOnMajorUpdate: true, failStepDown: true, mandatorySitting: false } },
  skills: [
    { kind: 'hard', title: 'การออกแบบ API แบบ REST', fcLinks: [{ code: 'DEMO-C2' }], levels: [{ level: 2, expectation: 'ออกแบบ API ใหม่ได้เอง', evidence: ['เอกสาร API'] }] },
    { kind: 'hard', title: 'การเขียนชุดทดสอบอัตโนมัติ', fcLinks: [{ code: 'DEMO-C2' }] },
    { kind: 'soft', title: 'การสื่อสารกับผู้ใช้งาน', fcLinks: [{ code: 'DEMO-C1' }] },
    { kind: 'soft', title: 'การเก็บความต้องการ', fcLinks: [{ code: 'DEMO-C1' }] },
  ],
}

/** The draft model on a private address (HR AI's self-hosted rule). */
const LOCAL = { provider: 'local', type: 'ollama' as const, url: 'http://192.168.1.20:11434/v1', selfHostedType: true, modelId: 'local:qwen3:32b' }

async function setup(): Promise<void> {
  ids = {}
  await ok(boss, 'PUT', '/admin/staff-module', { enabled: true })
  await ok(boss, 'POST', '/hr/grants', { personId: hr.id, grant: 'hr_admin' }, 201)
  for (const [key, who, emp] of [
    ['hr', hr, '200001'],
    ['viewer', viewer, '200002'],
    ['sup', sup, '200003'],
    ['sup2', sup2, '200004'],
    ['dev', dev, '200005'],
    ['dev2', dev2, '200006'],
    ['other', other, '200007'],
  ] as const) {
    ids[key] = (await ok<StaffDetail>(hr, 'POST', '/hr/staff', { employeeId: emp, name: key, ...(who !== hr && { personId: who.id }) }, 201)).id
    if (who === hr) await linkOwnRecord(ids[key]!, hr.id)
  }
  for (const [s, b] of [['dev', 'sup'], ['dev2', 'sup'], ['other', 'sup2']] as const) {
    await ok(hr, 'POST', `/hr/staff/${ids[s]}/supervisor`, { supervisorId: ids[b], validFrom: addDays(today(), -30) })
  }
  await ok(hr, 'POST', '/hr/grants', { personId: viewer.id, grant: 'hr_viewer' }, 201)
  await ok<CatalogueImportResult>(hr, 'POST', '/hr/catalogue/import', { bundle: BUNDLE, dryRun: false, commandId: randomUUID() })
  const rubric = (await ok<RubricVersion[]>(hr, 'GET', '/hr/rubrics'))[0]!
  await ok(hr, 'POST', `/hr/rubrics/${rubric.id}/state`, { state: 'approved' })
  ids.rubric = rubric.id
  for (const s of await ok<SkillSummary[]>(hr, 'GET', '/hr/skills')) await ok(hr, 'POST', `/hr/skills/${s.id}/decisions`, { decision: 'approve', version: s.version, commandId: randomUUID() })
  for (const s of await ok<SkillSummary[]>(hr, 'GET', '/hr/skills')) ids[s.title] = s.id
  const tracks = await ok<{ id: string; code: string }[]>(hr, 'GET', '/hr/planning/tracks')
  for (const t of tracks) ids[t.code] = t.id
}

/** A published cycle, with the approved rubric, whose supervisor planning window is open today (or closed). */
async function cycle(open = true, label = 'รอบทดลอง 2570'): Promise<CycleDetail> {
  const c = await ok<Cycle>(hr, 'POST', '/hr/cycles', { label, assessmentFy: 2027, certificationFy: 2028, rubricVersionId: ids.rubric }, 201)
  return ok<CycleDetail>(hr, 'POST', `/hr/cycles/${c.id}/timeline`, {
    version: c.version,
    phases: [
      open
        ? { phase: 'supervisor_planning', opensOn: addDays(today(), -3), closesOn: addDays(today(), 10) }
        : { phase: 'supervisor_planning', opensOn: addDays(today(), -30), closesOn: addDays(today(), -1) },
      { phase: 'portfolio', opensOn: addDays(today(), 20), closesOn: addDays(today(), 80) },
    ],
  })
}

const expect_ = (who: Who, cycleId: string, staffId: string, level: number, seq = 0, track = 'T-DEV') =>
  ok<Expectation>(who, 'POST', '/hr/expectations', { cycleId, staffId, trackId: ids[track], expectedLevel: level, seq, reason: 'ตามแผนหน่วยงาน', commandId: randomUUID() })

const plan = (who: Who, cycleId: string) => ok<TeamPlan>(who, 'GET', `/hr/plans/mine?cycleId=${cycleId}`)

/** Sup's plan, complete: both members expected at level 2 of T-DEV, two skills for each competency. */
async function completePlan(cycleId: string): Promise<TeamPlan> {
  await expect_(sup, cycleId, ids.dev!, 2)
  await expect_(sup, cycleId, ids.dev2!, 2)
  let p = await plan(sup, cycleId)
  p = await ok<TeamPlan>(sup, 'PUT', '/hr/plans/mine/skills', { cycleId, version: p.version, trackId: ids['T-DEV'], competencyCode: 'DEMO-C2', skillIds: [ids['การออกแบบ API แบบ REST'], ids['การเขียนชุดทดสอบอัตโนมัติ']] })
  return ok<TeamPlan>(sup, 'PUT', '/hr/plans/mine/skills', { cycleId, version: p.version, trackId: ids['T-DEV'], competencyCode: 'DEMO-C1', skillIds: [ids['การสื่อสารกับผู้ใช้งาน'], ids['การเก็บความต้องการ']] })
}

describe('certification status rules (§2.1, D10)', () => {
  it('reads Thai fiscal years and expiries from the policy', () => {
    expect(fiscalYearOf('2026-09-30')).toBe(2026)
    expect(fiscalYearOf('2026-10-01')).toBe(2027)
    const rules = { validityYears: { '1': null, '2': null, '3': 2, '4': 1 } }
    expect(expiryFor('2027-10-01', 3, rules)).toBe('2029-09-30')
    expect(expiryFor('2027-10-01', 4, rules)).toBe('2028-09-30')
    expect(expiryFor('2027-10-01', 2, rules)).toBeNull()
    expect(expiryFor('2027-10-01', 3, null)).toBeNull()
  })

  it('derives the status from the facts and the policy', () => {
    const base = { effectiveFrom: '2026-10-01', expiresOn: null, conditional: false, verified: true }
    const o = { on: '2027-06-01', renewOnMajorUpdate: true, majorUpdates: [] as string[] }
    expect(certStatus({ ...base, verified: false }, o)).toBe('pending_verification')
    expect(certStatus({ ...base, verified: false }, { ...o, needsReverification: true })).toBe('pending_verification')
    expect(certStatus(base, { ...o, needsReverification: true })).toBe('needs_reverification')
    // G1: recorded or verified by the person the record is linked to now, and not looked at again for them.
    expect(needsReverification({ createdBy: 'p', verifiedBy: 'q' }, 'p', new Set())).toBe(true)
    expect(needsReverification({ createdBy: 'q', verifiedBy: 'p' }, 'p', new Set())).toBe(true)
    expect(needsReverification({ createdBy: 'p', verifiedBy: 'q' }, 'p', new Set(['p']))).toBe(false)
    expect(needsReverification({ createdBy: 'p', verifiedBy: 'q' }, 'r', new Set())).toBe(false)
    expect(needsReverification({ createdBy: 'p', verifiedBy: 'q' }, null, new Set())).toBe(false)
    expect(certStatus({ ...base, conditional: true }, o)).toBe('conditional')
    expect(certStatus({ ...base, expiresOn: '2027-05-31' }, o)).toBe('expired')
    expect(certStatus({ ...base, expiresOn: '2027-06-01' }, o)).toBe('current')
    expect(certStatus(base, o)).toBe('continuing')
    expect(certStatus(base, { ...o, majorUpdates: ['2026-09-01'] })).toBe('continuing')
    expect(certStatus(base, { ...o, majorUpdates: ['2027-01-15'] })).toBe('renewal_due')
    expect(certStatus(base, { ...o, renewOnMajorUpdate: false, majorUpdates: ['2027-01-15'] })).toBe('continuing')
  })

  it('takes the latest certification of the track; an expired or unverified one leaves the level unknown', () => {
    const c = (level: number, effectiveFrom: string, status: Certification['status'], trackId = 't1') =>
      ({ id: randomUUID(), trackId, trackCode: trackId, trackName: '', level, effectiveFrom, expiresOn: null, basis: 'exam', conditional: false, verified: true, status, createdAt: effectiveFrom }) as Certification
    expect(summaryOf([], 't1')).toMatchObject({ status: 'not_certified', level: null })
    expect(summaryOf([c(2, '2025-10-01', 'continuing'), c(3, '2026-10-01', 'current')], 't1')).toMatchObject({ level: 3, status: 'current' })
    expect(summaryOf([c(3, '2025-10-01', 'expired')], 't1')).toMatchObject({ level: null, status: 'expired' })
    expect(summaryOf([c(3, '2025-10-01', 'pending_verification')], 't1')).toMatchObject({ level: null, status: 'pending_verification' })
    expect(summaryOf([c(3, '2025-10-01', 'current', 't2')], 't1').status).toBe('not_certified')
    expect(summaryOf([c(3, '2025-10-01', 'current', 't2')], null).level).toBe(3)
  })
})

describe('team plans, expectations, goals and IDPs (phase 3)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    app = await makeApp()
    boss = await login(app, 'boss')
    hr = await login(app, 'hr', { staff: true, name: 'ปรียา บุคคล' })
    viewer = await login(app, 'viewer', { staff: true, name: 'ธนา บริการ' })
    sup = await login(app, 'sup', { staff: true, name: 'กมล วิชาการ' })
    sup2 = await login(app, 'sup2', { staff: true, name: 'วรา ระบบดี' })
    dev = await login(app, 'dev', { staff: true, name: 'สมใจ ใจดี' })
    dev2 = await login(app, 'dev2', { staff: true, name: 'ปกรณ์ เครือข่าย' })
    other = await login(app, 'other', { staff: true, name: 'นภา ข้อมูล' })
    nurse = await login(app, 'nurse1')
    await setup()
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await app.close()
  })

  it('a supervisor plans in the window, submits a complete plan; HR approves; the person then sees it', async () => {
    const c = await cycle()
    const ctx = await ok<PlanningContext>(sup, 'GET', '/hr/planning')
    expect(ctx).toMatchObject({ supervisor: true, reader: false, minSkills: 2, window: { cycleId: c.id } })
    let p = await plan(sup, c.id)
    expect(p).toMatchObject({ id: null, state: 'draft', editable: true, version: 0 })
    expect(p.members.map((m) => m.name).sort()).toEqual(['ปกรณ์ เครือข่าย', 'สมใจ ใจดี'])
    expect(p.problems).toEqual(expect.arrayContaining([`no_expectation:${ids.dev}`, `no_expectation:${ids.dev2}`]))
    // Nobody else sets sup's people's expectations (the same 404 as for nobody: L3); a level above the track's maximum is refused.
    await fails(sup2, 'POST', '/hr/expectations', { cycleId: randomUUID(), staffId: randomUUID(), trackId: ids['T-DEV'], expectedLevel: 2, seq: 0, commandId: randomUUID() }, 404)
    await fails(sup2, 'POST', '/hr/expectations', { cycleId: c.id, staffId: ids.dev, trackId: ids['T-DEV'], expectedLevel: 2, seq: 0, commandId: randomUUID() }, 404)
    await fails(dev, 'POST', '/hr/expectations', { cycleId: c.id, staffId: ids.dev, trackId: ids['T-DEV'], expectedLevel: 2, seq: 0, commandId: randomUUID() }, 404)
    await fails(viewer, 'POST', '/hr/expectations', { cycleId: c.id, staffId: ids.dev, trackId: ids['T-DEV'], expectedLevel: 2, seq: 0, commandId: randomUUID() }, 404)
    await fails(sup, 'POST', '/hr/expectations', { cycleId: c.id, staffId: ids.dev, trackId: ids['T-OPS'], expectedLevel: 4, seq: 0, commandId: randomUUID() }, 409, 'above_track_max')
    const e1 = await expect_(sup, c.id, ids.dev!, 2)
    expect(e1).toMatchObject({ seq: 1, trackCode: 'T-DEV', expectedLevel: 2, currentLevel: null, basis: 'unknown', setBy: 'กมล วิชาการ' })
    // A stale version is refused; a repeated command answers the same.
    await fails(sup, 'POST', '/hr/expectations', { cycleId: c.id, staffId: ids.dev, trackId: ids['T-DEV'], expectedLevel: 3, seq: 0, commandId: randomUUID() }, 409, 'version_conflict')
    const cmd = { cycleId: c.id, staffId: ids.dev2, trackId: ids['T-DEV'], expectedLevel: 2, seq: 0, reason: '', commandId: randomUUID() }
    const e2 = await ok<Expectation>(sup, 'POST', '/hr/expectations', cmd)
    expect(await ok<Expectation>(sup, 'POST', '/hr/expectations', cmd)).toEqual(e2)
    p = await plan(sup, c.id)
    expect(p.requirements.map((r) => [r.trackCode, r.competencyCode, r.requiredLevel, r.met])).toEqual([
      ['T-DEV', 'DEMO-C1', 1, false],
      ['T-DEV', 'DEMO-C2', 2, false],
    ])
    // Only approved skills linked to the competency.
    await fails(sup, 'PUT', '/hr/plans/mine/skills', { cycleId: c.id, version: p.version, trackId: ids['T-DEV'], competencyCode: 'DEMO-C2', skillIds: [ids['การสื่อสารกับผู้ใช้งาน']] }, 409, 'skill_not_linked')
    p = await ok<TeamPlan>(sup, 'PUT', '/hr/plans/mine/basket', { cycleId: c.id, version: p.version, skillIds: [ids['การออกแบบ API แบบ REST']] })
    expect(p.basket.map((s) => s.title)).toEqual(['การออกแบบ API แบบ REST'])
    await fails(sup, 'PUT', '/hr/plans/mine/basket', { cycleId: c.id, version: p.version - 1, skillIds: [] }, 409, 'version_conflict')
    p = await ok<TeamPlan>(sup, 'PUT', '/hr/plans/mine/skills', { cycleId: c.id, version: p.version, trackId: ids['T-DEV'], competencyCode: 'DEMO-C2', skillIds: [ids['การออกแบบ API แบบ REST']] })
    const incomplete = await fails(sup, 'POST', '/hr/plans/mine/submit', { cycleId: c.id, version: p.version, commandId: randomUUID() }, 409, 'plan_incomplete')
    expect(incomplete.missing).toEqual(['skills:T-DEV:DEMO-C1', 'skills:T-DEV:DEMO-C2'])
    p = await completePlanSkills(c.id, p.version)
    expect(p.problems).toEqual([])
    // Before approval the person sees no expectation yet (still the supervisor's draft).
    expect((await ok<MyCompetency>(dev, 'GET', `/hr/me/competency?cycleId=${c.id}`)).expectation).toBeNull()
    const submitted = await ok<TeamPlan>(sup, 'POST', '/hr/plans/mine/submit', { cycleId: c.id, version: p.version, commandId: randomUUID() })
    expect(submitted.state).toBe('submitted')
    expect((await (await testDb()).select().from(notifications).where(eq(notifications.personId, hr.id))).some((n) => n.title === 'แผนทีมรออนุมัติ')).toBe(true)
    await fails(sup, 'POST', '/hr/expectations', { cycleId: c.id, staffId: ids.dev, trackId: ids['T-DEV'], expectedLevel: 3, seq: 1, commandId: randomUUID() }, 409, 'plan_submitted')
    // HR readers read every plan (audited); only HR admins decide; returning needs a reason.
    const list = await ok<PlanSummary[]>(viewer, 'GET', `/hr/plans?cycleId=${c.id}`)
    expect(list.find((x) => x.supervisor.staffId === ids.sup)).toMatchObject({ state: 'submitted', members: 2, withExpectation: 2, complete: true })
    await fails(sup, 'GET', `/hr/plans?cycleId=${c.id}`, undefined, 403)
    await ok<TeamPlan>(viewer, 'GET', `/hr/plans/${submitted.id}`)
    const reads = await (await testDb()).select().from(hrAudit).where(and(eq(hrAudit.action, 'view_list'), eq(hrAudit.objectKind, 'plan')))
    // The list of plans names the supervisors (L5); opening one names its members.
    expect(reads.map((r) => [...r.subjectStaffIds].sort().join()).sort()).toEqual([[ids.sup, ids.sup2].sort().join(), [ids.dev, ids.dev2].sort().join()].sort())
    expect(reads.every((r) => r.actorId === viewer.id)).toBe(true)
    // Someone who may not read it gets the same 404 as for a plan that does not exist (L3).
    await fails(sup2, 'GET', `/hr/plans/${submitted.id}`, undefined, 404)
    await fails(sup2, 'GET', `/hr/plans/${randomUUID()}`, undefined, 404)
    await fails(viewer, 'POST', `/hr/plans/${submitted.id}/decision`, { decision: 'approve', version: submitted.version, commandId: randomUUID() }, 403)
    await fails(hr, 'POST', `/hr/plans/${submitted.id}/decision`, { decision: 'return', version: submitted.version, commandId: randomUUID() }, 409, 'reason_required')
    const approved = await ok<TeamPlan>(hr, 'POST', `/hr/plans/${submitted.id}/decision`, { decision: 'approve', version: submitted.version, commandId: randomUUID() })
    expect(approved).toMatchObject({ state: 'approved', approvedBy: 'ปรียา บุคคล', selfApproved: false, editable: false })
    // The person reads their expectation, the chosen skills and (later) the supervisor's IDP.
    const mine = await ok<MyCompetency>(dev, 'GET', `/hr/me/competency?cycleId=${c.id}`)
    expect(mine).toMatchObject({ planApproved: true, expectation: { expectedLevel: 2, trackCode: 'T-DEV' }, certification: { status: 'not_certified' } })
    expect(mine.skills.map((s) => [s.competencyCode, s.skills.length])).toEqual([
      ['DEMO-C1', 2],
      ['DEMO-C2', 2],
    ])
    expect((await (await testDb()).select().from(notifications).where(eq(notifications.personId, dev.id))).some((n) => n.title === 'แผนพัฒนาของคุณพร้อมแล้ว')).toBe(true)
    // Locked: an approved plan's expectations change only after an HR admin reopens the person.
    await fails(sup, 'POST', '/hr/expectations', { cycleId: c.id, staffId: ids.dev, trackId: ids['T-DEV'], expectedLevel: 3, seq: 1, commandId: randomUUID() }, 409, 'plan_approved')
    await fails(sup, 'POST', `/hr/plans/${approved.id}/reopen`, { staffId: ids.dev, version: approved.version, reason: 'ย้ายงาน' }, 403)
    const reopened = await ok<TeamPlan>(hr, 'POST', `/hr/plans/${approved.id}/reopen`, { staffId: ids.dev, version: approved.version, reason: 'ย้ายงาน' })
    expect(reopened.members.find((m) => m.staffId === ids.dev)).toMatchObject({ reopened: true, editable: true })
    expect(reopened.members.find((m) => m.staffId === ids.dev2)).toMatchObject({ reopened: false, editable: false })
    expect((await expect_(sup, c.id, ids.dev!, 3, 1)).seq).toBe(2)
    await fails(sup, 'POST', '/hr/expectations', { cycleId: c.id, staffId: ids.dev2, trackId: ids['T-DEV'], expectedLevel: 3, seq: 1, commandId: randomUUID() }, 409, 'plan_approved')
    // Re-approving locks the person again; a reset takes the whole plan back to draft (with a reason).
    const again = await ok<TeamPlan>(hr, 'POST', `/hr/plans/${approved.id}/decision`, { decision: 'approve', version: (await plan(sup, c.id)).version, commandId: randomUUID() })
    expect(again.members.every((m) => !m.reopened)).toBe(true)
    await fails(hr, 'POST', `/hr/plans/${approved.id}/decision`, { decision: 'reset', version: again.version, commandId: randomUUID() }, 409, 'reason_required')
    const reset = await ok<TeamPlan>(hr, 'POST', `/hr/plans/${approved.id}/decision`, { decision: 'reset', version: again.version, reason: 'ปรับโครงสร้างทีม', commandId: randomUUID() })
    expect(reset).toMatchObject({ state: 'draft', approvedAt: null })
    expect((await ok<MyCompetency>(dev, 'GET', `/hr/me/competency?cycleId=${c.id}`)).expectation).toBeNull()
    // Expectations are append-only.
    await refused((await testDb()).execute(sql`update expectations set expected_level = 4`), /append-only/)
  })

  it('refuses supervisors out of the window (HR admins act any time), and keeps the module closed to everyone else', async () => {
    const c = await cycle(false)
    expect((await plan(sup, c.id)).editable).toBe(false)
    await fails(sup, 'POST', '/hr/expectations', { cycleId: c.id, staffId: ids.dev, trackId: ids['T-DEV'], expectedLevel: 2, seq: 0, commandId: randomUUID() }, 409, 'window_closed')
    await fails(sup, 'PUT', '/hr/plans/mine/basket', { cycleId: c.id, version: 0, skillIds: [] }, 409, 'window_closed')
    expect((await expect_(hr, c.id, ids.dev!, 2)).setBy).toBe('ปรียา บุคคล')
    await fails(boss, 'GET', '/hr/planning', undefined, 404)
    await fails(nurse, 'GET', '/hr/planning', undefined, 404)
    await fails(boss, 'GET', `/hr/plans?cycleId=${c.id}`, undefined, 404)
    await fails(dev, 'GET', `/hr/plans/by-supervisor/${ids.sup}?cycleId=${c.id}`, undefined, 404)
    // Someone else's certifications: themselves, their supervisor, HR readers only.
    await fails(other, 'GET', `/hr/staff/${ids.dev}/certifications`, undefined, 404)
    await ok(sup, 'GET', `/hr/staff/${ids.dev}/certifications`)
    await ok(dev, 'GET', `/hr/staff/${ids.dev}/certifications`)
    await ok(viewer, 'GET', `/hr/staff/${ids.dev}/certifications`)
    const read = await (await testDb()).select().from(hrAudit).where(and(eq(hrAudit.action, 'view'), eq(hrAudit.objectKind, 'certification')))
    expect(read.map((r) => r.actorId)).toEqual([viewer.id])
  })

  it('keeps the person\'s own goal theirs, versioned, and readable by their supervisor', async () => {
    const c = await cycle()
    const g = await ok<PersonalGoal>(dev, 'PUT', '/hr/me/goal', { cycleId: c.id, trackId: ids['T-DEV'], targetLevel: 3, note: 'อยากออกแบบระบบเอง', version: 0 })
    expect(g).toMatchObject({ targetLevel: 3, version: 1, trackCode: 'T-DEV' })
    await fails(dev, 'PUT', '/hr/me/goal', { cycleId: c.id, trackId: ids['T-DEV'], targetLevel: 4, version: 0 }, 409, 'version_conflict')
    expect((await ok<PersonalGoal>(dev, 'PUT', '/hr/me/goal', { cycleId: c.id, trackId: ids['T-DEV'], targetLevel: 4, version: 1 })).version).toBe(2)
    expect((await plan(sup, c.id)).members.find((m) => m.staffId === ids.dev)!.goal).toMatchObject({ targetLevel: 4 })
    // A supervisor setting the expectation never touches the goal.
    await expect_(sup, c.id, ids.dev!, 2)
    expect((await ok<MyCompetency>(dev, 'GET', `/hr/me/competency?cycleId=${c.id}`)).goal).toMatchObject({ targetLevel: 4, version: 2 })
    // The export of my data carries it.
    const exported = (await call(dev, 'GET', '/hr/me/export')).json()
    expect(exported.competency.personalGoals[0]).toMatchObject({ targetLevel: 4 })
    expect(exported.competency.expectations[0]).toMatchObject({ expectedLevel: 2, seq: 1 })
  })

  it('drafts an IDP with AI only through the HR model, without the person, and drops an answer for an older expectation', async () => {
    const c = await cycle()
    await completePlan(c.id)
    const idpOf = async () => (await plan(sup, c.id)).members.find((m) => m.staffId === ids.dev)!.idp!
    let idp = await idpOf()
    expect(idp).toMatchObject({ expectationSeq: 1, state: 'pending', aiText: '', humanText: '' })
    await fails(sup, 'POST', `/hr/idps/${idp.id}/ai-draft`, undefined, 409, 'hr_ai_off')
    vi.spyOn(app.deps.ai, 'endpoint').mockReturnValue(LOCAL)
    await ok<HrAiState>(boss, 'PUT', '/admin/hr-ai', { enabled: true, model: 'self_hosted' })
    const generate = vi.spyOn(app.deps.ai, 'generateObject').mockResolvedValue({ model: 'local:qwen3:32b', object: { outlook: 'raise', plan: 'เขียนชุดทดสอบให้โมดูลหลัก แล้วเก็บ MR เป็นหลักฐาน' } } as never)
    // Not their supervisor: no.
    await fails(sup2, 'POST', `/hr/idps/${idp.id}/ai-draft`, undefined, 404)
    await fails(dev, 'POST', `/hr/idps/${idp.id}/ai-draft`, undefined, 403)
    const r = await ok<IdpAiResult>(sup, 'POST', `/hr/idps/${idp.id}/ai-draft`)
    expect(r.outcome).toBe('ready')
    expect(r.idp.aiText).toBe('ยกระดับ\nเขียนชุดทดสอบให้โมดูลหลัก แล้วเก็บ MR เป็นหลักฐาน')
    expect(r.idp.humanText).toBe('')
    const sent = generate.mock.calls[0]![0]
    expect(sent).toMatchObject({ job: 'draft', feature: 'hr-idp', noRedirect: true, billing: { department: true } })
    for (const leak of ['สมใจ', 'ใจดี', '200005', 'กมล', 'dev', ids.dev]) expect(sent.prompt).not.toContain(leak)
    expect(JSON.parse(sent.prompt)).toMatchObject({ expectedLevel: 2, currentLevel: null, track: { name: 'นักพัฒนาระบบ' } })
    // The supervisor accepts and edits; the person reads the supervisor's text only, and comments.
    idp = await ok<Idp>(sup, 'PUT', `/hr/idps/${idp.id}`, { humanText: 'ไตรมาส 1: เขียนชุดทดสอบ', version: r.idp.version })
    await fails(sup, 'PUT', `/hr/idps/${idp.id}`, { humanText: 'x', version: r.idp.version }, 409, 'version_conflict')
    await fails(dev, 'PUT', `/hr/idps/${idp.id}`, { humanText: 'x', version: idp.version }, 403)
    // Before the plan is approved the person neither reads the supervisor's draft nor comments on it (L2).
    const early = await call(dev, 'POST', `/hr/idps/${idp.id}/comment`, { comment: 'ก่อนอนุมัติ', version: idp.version })
    expect([early.statusCode, early.json().reason]).toEqual([409, 'plan_not_approved'])
    expect(early.body).not.toContain('ไตรมาส 1')
    const p = await plan(sup, c.id)
    await ok(sup, 'POST', '/hr/plans/mine/submit', { cycleId: c.id, version: p.version, commandId: randomUUID() })
    await ok(hr, 'POST', `/hr/plans/${p.id}/decision`, { decision: 'approve', version: p.version + 1, commandId: randomUUID() })
    const mine = await ok<MyCompetency>(dev, 'GET', `/hr/me/competency?cycleId=${c.id}`)
    expect(mine.idp).toMatchObject({ humanText: 'ไตรมาส 1: เขียนชุดทดสอบ', aiText: '' })
    const commented = await ok<Idp>(dev, 'POST', `/hr/idps/${idp.id}/comment`, { comment: 'ขอเพิ่มเรื่องการออกแบบ', version: mine.idp!.version })
    expect(commented).toMatchObject({ staffComment: 'ขอเพิ่มเรื่องการออกแบบ', humanText: 'ไตรมาส 1: เขียนชุดทดสอบ', aiText: '' })
    // A comment does not change the supervisor's version: their next save is not refused as stale.
    expect(commented.version).toBe(mine.idp!.version)
    expect((await ok<MyCompetency>(dev, 'GET', `/hr/me/competency?cycleId=${c.id}`)).idp!.staffComment).toBe('ขอเพิ่มเรื่องการออกแบบ')
    await fails(sup, 'POST', `/hr/idps/${idp.id}/comment`, { comment: 'x', version: commented.version }, 403)
    expect((await (await testDb()).select().from(notifications).where(eq(notifications.personId, sup.id))).some((n) => n.title === 'ความเห็นต่อแผนพัฒนารายบุคคล')).toBe(true)
    // An answer for an older expectation version is dropped: the expectation changes while the model writes.
    await ok(hr, 'POST', `/hr/plans/${p.id}/reopen`, { staffId: ids.dev, version: (await plan(sup, c.id)).version, reason: 'ปรับระดับ' })
    generate.mockImplementation((async () => {
      await expect_(sup, c.id, ids.dev!, 3, 1)
      return { model: 'm', object: { outlook: 'raise', plan: 'แผนสำหรับระดับเดิม' } }
    }) as never)
    const late = await ok<IdpAiResult>(sup, 'POST', `/hr/idps/${idp.id}/ai-draft`)
    expect(late.outcome).toBe('dropped')
    expect(late.idp).toMatchObject({ expectationSeq: 2, aiText: '', humanText: 'ไตรมาส 1: เขียนชุดทดสอบ', stale: true })
    // A failed call leaves the text alone.
    generate.mockRejectedValue(new Error('down'))
    expect((await ok<IdpAiResult>(sup, 'POST', `/hr/idps/${idp.id}/ai-draft`)).outcome).toBe('failed')
    // The receipt of the draft: model, prompt version, input hash, no text.
    const receipts = await (await testDb()).select().from(hrAudit).where(eq(hrAudit.action, 'idp_ai'))
    expect(receipts).toHaveLength(1)
    expect(receipts[0]!.after).toMatchObject({ promptVersion: 'hr-idp/1', seq: 1, outlook: 'raise' })
    expect(JSON.stringify(receipts[0]!.after)).not.toContain('ชุดทดสอบ')
  })

  it('records certifications by HR admins, unverified until verified, and never edits their facts', async () => {
    const input = { staffId: ids.dev, trackId: ids['T-DEV'], level: 3, effectiveFrom: '2026-10-01', basis: 'exam', reason: 'ผลสอบรอบ 2569', commandId: randomUUID() }
    await fails(sup, 'POST', '/hr/certifications', input, 403)
    await fails(viewer, 'POST', '/hr/certifications', input, 403)
    const cert = await ok<Certification>(hr, 'POST', '/hr/certifications', input, 201)
    // Level 3 lasts two fiscal years under the policy: FY 2027 and 2028.
    expect(cert).toMatchObject({ level: 3, expiresOn: '2028-09-30', verified: false, status: 'pending_verification' })
    expect(await ok<Certification>(hr, 'POST', '/hr/certifications', input, 201)).toEqual(cert)
    await fails(sup, 'POST', `/hr/certifications/${cert.id}/verify`, {}, 403)
    // Nobody records their own certification (M1).
    await fails(hr, 'POST', '/hr/certifications', { ...input, staffId: ids.hr, commandId: randomUUID() }, 403, 'self_certification')
    // The only HR admin may verify what they recorded, with a reason, marked on the row and in the audit.
    await fails(hr, 'POST', `/hr/certifications/${cert.id}/verify`, {}, 409, 'reason_required')
    await fails(hr, 'POST', `/hr/certifications/${cert.id}/verify`, { reason: 'ตรวจแล้ว' }, 409, 'reason_too_short')
    await ok(hr, 'POST', `/hr/certifications/${cert.id}/verify`, { reason: 'ผู้ดูแลคนเดียว ตรวจกับเอกสารผลสอบแล้ว' }, 204)
    await fails(hr, 'POST', `/hr/certifications/${cert.id}/verify`, { reason: 'x' }, 409, 'already_verified')
    expect((await (await testDb()).select().from(certifications).where(eq(certifications.id, cert.id)))[0]).toMatchObject({ verified: true, verifiedBy: hr.id, createdBy: hr.id, selfVerified: true })
    const verified = (await ok<{ certifications: Certification[] }>(dev, 'GET', `/hr/staff/${ids.dev}/certifications`)).certifications[0]!
    expect(verified.status).toBe(verified.expiresOn! < today() ? 'expired' : 'current')
    expect(verified.selfVerified).toBe(true)
    const row = (await (await testDb()).select().from(hrAudit).where(eq(hrAudit.action, 'cert_verify')))[0]!
    expect(row.after).toMatchObject({ verified: true, selfVerified: true })
    const db = await testDb()
    await refused(db.update(certifications).set({ level: 4 }).where(eq(certifications.id, cert.id)), /append-only/)
    await refused(db.update(certifications).set({ verified: false }).where(eq(certifications.id, cert.id)), /append-only/)
    await refused(db.update(certifications).set({ selfVerified: false }).where(eq(certifications.id, cert.id)), /append-only/)
    await refused(db.update(certifications).set({ createdBy: viewer.id }).where(eq(certifications.id, cert.id)), /append-only/)
    // With a second HR admin, four eyes: the one who recorded it never verifies it; the other does, unmarked.
    // 1.104.0 re-review 2, N1: an account whose sign-in an administrator set within 7 days (Admin → People) is not
    // made HR admin, nor the second pair of eyes; it could be the administrator's own puppet.
    const [vp] = await db.select({ sub: people.keycloakSub }).from(people).where(eq(people.id, viewer.id))
    const [cool] = await db.insert(accountCredentialSets).values({ keycloakSub: vp!.sub, username: 'viewer', kind: 'created', setBy: hr.id }).returning()
    await fails(hr, 'POST', '/hr/grants', { personId: viewer.id, grant: 'hr_admin' }, 403, 'credential_cooling')
    await db.update(accountCredentialSets).set({ at: new Date(Date.now() - 8 * 86_400_000) }).where(eq(accountCredentialSets.id, cool!.id))
    await ok(hr, 'POST', '/hr/grants', { personId: viewer.id, grant: 'hr_admin' }, 201)
    const second = await ok<Certification>(hr, 'POST', '/hr/certifications', { ...input, staffId: ids.dev2, commandId: randomUUID() }, 201)
    await fails(hr, 'POST', `/hr/certifications/${second.id}/verify`, { reason: 'ขอยืนยันเอง' }, 403, 'four_eyes')
    // A password typed for the other HR admin yesterday: they are not the second pair of eyes yet.
    const [typed] = await db.insert(accountCredentialSets).values({ keycloakSub: vp!.sub, username: 'viewer', kind: 'password', setBy: hr.id, at: new Date(Date.now() - 86_400_000) }).returning()
    await fails(viewer, 'POST', `/hr/certifications/${second.id}/verify`, {}, 403, 'credential_cooling')
    await db.update(accountCredentialSets).set({ at: new Date(Date.now() - 8 * 86_400_000) }).where(eq(accountCredentialSets.id, typed!.id))
    await ok(viewer, 'POST', `/hr/certifications/${second.id}/verify`, {}, 204)
    expect((await db.select().from(certifications).where(eq(certifications.id, second.id)))[0]).toMatchObject({ verifiedBy: viewer.id, selfVerified: false })
    // Nor does anyone verify a certification about themselves, even one someone else recorded.
    const about = await ok<Certification>(viewer, 'POST', '/hr/certifications', { ...input, staffId: ids.hr, commandId: randomUUID() }, 201)
    await fails(hr, 'POST', `/hr/certifications/${about.id}/verify`, { reason: 'x' }, 403, 'self_certification')
    await refused(db.delete(certifications).where(eq(certifications.id, cert.id)), /append-only/)
    // The expectation set afterwards records the certified level.
    const c = await cycle()
    expect(await expect_(sup, c.id, ids.dev!, 4)).toMatchObject({ currentLevel: verified.status === 'current' ? 3 : null, basis: verified.status === 'current' ? 'certified' : 'unknown' })
  })

  it('never lets an HR admin unlink their own record to certify themselves (M1-bis)', async () => {
    const db = await testDb()
    const input = { trackId: ids['T-DEV'], level: 2, effectiveFrom: '2026-10-01', basis: 'exam', reason: 'ผลสอบรอบ 2569' }
    const mine = await ok<StaffDetail>(hr, 'GET', `/hr/staff/${ids.hr}`)
    // Nobody changes the link of their own record, either way: another HR admin does it.
    await fails(hr, 'PATCH', `/hr/staff/${ids.hr}`, { version: mine.version, personId: null }, 403, 'self_link')
    const otherRec = await ok<StaffDetail>(hr, 'POST', '/hr/staff', { employeeId: '200099', name: 'ว่าง' }, 201)
    await fails(hr, 'PATCH', `/hr/staff/${otherRec.id}`, { version: otherRec.version, personId: hr.id }, 403, 'self_link')
    await ok(hr, 'POST', '/hr/grants', { personId: viewer.id, grant: 'hr_admin' }, 201)
    await ok(viewer, 'PATCH', `/hr/staff/${ids.hr}`, { version: mine.version, personId: null })
    // Unlinked now, but the access history says it was this admin's record.
    await fails(hr, 'POST', '/hr/certifications', { ...input, staffId: ids.hr, commandId: randomUUID() }, 403, 'self_certification')
    const byOther = await ok<Certification>(viewer, 'POST', '/hr/certifications', { ...input, staffId: ids.hr, commandId: randomUUID() }, 201)
    expect((await db.select().from(certifications).where(eq(certifications.id, byOther.id)))[0]!.subjectPersonId).toBeNull()
    await fails(hr, 'POST', `/hr/certifications/${byOther.id}/verify`, { reason: 'ตรวจกับเอกสารผลสอบแล้ว' }, 403, 'self_certification')
    // A certification records who the record belonged to when it was made, and that is locked.
    const aboutDev = await ok<Certification>(viewer, 'POST', '/hr/certifications', { ...input, staffId: ids.dev, commandId: randomUUID() }, 201)
    expect((await db.select().from(certifications).where(eq(certifications.id, aboutDev.id)))[0]!.subjectPersonId).toBe(dev.id)
    await refused(db.update(certifications).set({ subjectPersonId: null }).where(eq(certifications.id, aboutDev.id)), /append-only/)
  })

  it('links a record carrying a certification by its person only by another admin with a reason; it counts once re-verified (M1-ter, G1)', async () => {
    const db = await testDb()
    const errorsOf = async (who: Who, csv: string) =>
      (await ok<StaffImportResult>(who, 'POST', '/hr/import', { csv, dryRun: true })).rows.flatMap((r) => r.errors.map((e) => e.code))
    const certsOf = async (staffId: string) => (await ok<{ certifications: Certification[] }>(viewer, 'GET', `/hr/staff/${staffId}/certifications`)).certifications
    // POST /hr/staff: never to oneself, a new record included.
    await fails(hr, 'POST', '/hr/staff', { employeeId: '200050', name: 'ใหม่', personId: hr.id }, 403, 'self_link')
    await ok(hr, 'POST', '/hr/grants', { personId: viewer.id, grant: 'hr_admin' }, 201)
    const mine = await ok<StaffDetail>(hr, 'GET', `/hr/staff/${ids.hr}`)
    const unlinked = await ok<StaffDetail>(viewer, 'PATCH', `/hr/staff/${ids.hr}`, { version: mine.version, personId: null })
    // CSV: a row whose username is the importer is refused.
    expect(await errorsOf(hr, 'employee_id,username\n200001,hr')).toEqual(['self_link'])
    // Recording a record certifies nothing: another admin links hr back to the record hr created, no reason needed (G1).
    const back = await ok<StaffDetail>(viewer, 'PATCH', `/hr/staff/${ids.hr}`, { version: unlinked.version, personId: hr.id })
    await ok(viewer, 'PATCH', `/hr/staff/${ids.hr}`, { version: back.version, personId: null })
    // A record another admin recorded, certified by hr while it was nobody's: one verified by viewer, one left unverified.
    const y = await ok<StaffDetail>(viewer, 'POST', '/hr/staff', { employeeId: '200070', name: 'ว่าง' }, 201)
    const input = { staffId: y.id, trackId: ids['T-DEV'], level: 2, effectiveFrom: '2026-10-01', basis: 'exam', reason: 'ผลสอบรอบ 2569' }
    const c1 = await ok<Certification>(hr, 'POST', '/hr/certifications', { ...input, commandId: randomUUID() }, 201)
    const c2 = await ok<Certification>(hr, 'POST', '/hr/certifications', { ...input, trackId: ids['T-OPS'], commandId: randomUUID() }, 201)
    await ok(viewer, 'POST', `/hr/certifications/${c1.id}/verify`, {}, 204)
    expect((await certsOf(y.id)).find((c) => c.id === c1.id)!.status).toBe('renewal_due')
    // PATCH or CSV by another admin without a reason: refused (the CSV has no reason column).
    await fails(viewer, 'PATCH', `/hr/staff/${y.id}`, { version: y.version, personId: hr.id }, 409, 'recorded_by_person')
    expect(await errorsOf(viewer, 'employee_id,username\n200070,hr')).toEqual(['recorded_by_person'])
    // The directory claim waits for an HR admin, who approves it with a reason.
    const token = await signToken({ sub: 'sub-hr', preferred_username: 'hr', name: 'ปรียา บุคคล', groups: ['/it-dev'], employee_id: '200070' })
    expect((await ok<HrMe>({ token, id: hr.id }, 'GET', '/hr/me')).enrolled).toBe(false)
    const held = await ok<StaffDetail>(viewer, 'GET', `/hr/staff/${y.id}`)
    expect(held).toMatchObject({ personId: null, pendingLink: { personId: hr.id } })
    expect((await db.select().from(hrAudit).where(and(eq(hrAudit.action, 'link_hold'), eq(hrAudit.subjectStaffId, y.id))))[0]!.reason).toContain('certifications')
    await fails(viewer, 'POST', `/hr/staff/${y.id}/pending-link`, { approve: true, version: held.version }, 409, 'recorded_by_person')
    await fails(hr, 'POST', `/hr/staff/${y.id}/pending-link`, { approve: true, version: held.version, reason: 'ระเบียนของฉันเอง' }, 403, 'self_link')
    await ok(viewer, 'POST', `/hr/staff/${y.id}/pending-link`, { approve: true, version: held.version, reason: 'ตรวจกับทะเบียนบุคคลแล้ว' })
    // Now hr's own: the certification hr recorded stops counting until another admin looks again.
    expect((await certsOf(y.id)).find((c) => c.id === c1.id)!.status).toBe('needs_reverification')
    const comp = await ok<MyCompetency>(hr, 'GET', '/hr/me/competency')
    expect(comp.certifications.find((c) => c.id === c1.id)!.status).toBe('needs_reverification')
    await fails(hr, 'POST', `/hr/certifications/${c1.id}/reverify`, { reason: 'ของฉันเอง' }, 403, 'self_certification')
    // Nor by who verified it the first time (1.76.0): a third HR admin looks again.
    await fails(viewer, 'POST', `/hr/certifications/${c1.id}/reverify`, { reason: 'ตรวจเอกสารผลสอบอีกครั้ง' }, 403, 'four_eyes')
    await ok(hr, 'POST', '/hr/grants', { personId: sup2.id, grant: 'hr_admin' }, 201)
    // 1.104.0 re-review 2, N1: not while an administrator typed sup2's password within 7 days.
    const [s2] = await db.select({ sub: people.keycloakSub }).from(people).where(eq(people.id, sup2.id))
    const [typed] = await db.insert(accountCredentialSets).values({ keycloakSub: s2!.sub, username: 'sup2', kind: 'password', setBy: hr.id }).returning()
    await fails(sup2, 'POST', `/hr/certifications/${c1.id}/reverify`, { reason: 'ตรวจเอกสารผลสอบอีกครั้ง' }, 403, 'credential_cooling')
    await db.delete(accountCredentialSets).where(eq(accountCredentialSets.id, typed!.id))
    await fails(sup2, 'POST', `/hr/certifications/${c1.id}/reverify`, {}, 409, 'reason_required')
    await ok(sup2, 'POST', `/hr/certifications/${c1.id}/reverify`, { reason: 'ตรวจเอกสารผลสอบอีกครั้ง' }, 204)
    expect((await certsOf(y.id)).find((c) => c.id === c1.id)!.status).toBe('renewal_due')
    await fails(sup2, 'POST', `/hr/certifications/${c1.id}/reverify`, { reason: 'ซ้ำ' }, 409, 'already_verified')
    // Verifying the unverified one now is that second look: it needs a reason, and then counts.
    await fails(viewer, 'POST', `/hr/certifications/${c2.id}/verify`, {}, 409, 'reason_required')
    await ok(viewer, 'POST', `/hr/certifications/${c2.id}/verify`, { reason: 'ตรวจเอกสารผลสอบแล้ว' }, 204)
    expect((await certsOf(y.id)).find((c) => c.id === c2.id)!.status).not.toBe('needs_reverification')
    // A certification with no link to who recorded it needs no second look; the facts stay append-only.
    const aboutDev = await ok<Certification>(viewer, 'POST', '/hr/certifications', { ...input, staffId: ids.dev, commandId: randomUUID() }, 201)
    await ok(hr, 'POST', `/hr/certifications/${aboutDev.id}/verify`, {}, 204)
    await fails(hr, 'POST', `/hr/certifications/${aboutDev.id}/reverify`, { reason: 'ไม่จำเป็น' }, 409, 'not_needed')
    await refused(db.update(certificationReverifications).set({ reason: 'แก้' }), /append-only/)
    await refused(db.delete(certificationReverifications), /append-only/)
    // Someone who never touched it may still be linked.
    const z = await ok<StaffDetail>(viewer, 'POST', '/hr/staff', { employeeId: '200071', name: 'ว่าง 2' }, 201)
    const fresh = await login(app, 'staff9', { staff: true })
    expect(await ok<StaffDetail>(hr, 'PATCH', `/hr/staff/${z.id}`, { version: z.version, personId: fresh.id })).toMatchObject({ personId: fresh.id })
  })

  it('counts an HR admin revoked within 30 days for four eyes, and tells the revoked person (L-a)', async () => {
    const input = { staffId: ids.dev, trackId: ids['T-DEV'], level: 2, effectiveFrom: '2026-10-01', basis: 'exam', reason: 'ผลสอบรอบ 2569', commandId: randomUUID() }
    const g = await ok<{ id: string }>(hr, 'POST', '/hr/grants', { personId: viewer.id, grant: 'hr_admin' }, 201)
    await ok(hr, 'DELETE', `/hr/grants/${g.id}`, undefined, 204)
    const told = await (await testDb()).select().from(notifications).where(eq(notifications.personId, viewer.id))
    expect(told.some((n) => n.kind === 'security_alert' && n.title.includes('ของคุณถูกถอน'))).toBe(true)
    // Revoking the other admin first does not make this one the only admin.
    const cert = await ok<Certification>(hr, 'POST', '/hr/certifications', input, 201)
    await fails(hr, 'POST', `/hr/certifications/${cert.id}/verify`, { reason: 'ผู้ดูแลคนเดียว ตรวจกับเอกสารผลสอบแล้ว' }, 403, 'four_eyes')
    // Thirty days on, it does.
    await (await testDb()).execute(sql`UPDATE hr_grants SET revoked_at = now() - interval '31 days' WHERE id = ${g.id}`)
    await ok(hr, 'POST', `/hr/certifications/${cert.id}/verify`, { reason: 'ผู้ดูแลคนเดียว ตรวจกับเอกสารผลสอบแล้ว' }, 204)
  })

  it('imports the cut-over bundle: dry run first, all or nothing, once, never over what Yoda holds', async () => {
    const c = await cycle()
    await expect_(sup2, c.id, ids.other!, 1)
    const bundle = {
      format: 'yoda-staff-bundle',
      version: 1,
      certifications: [
        { sourceRef: 'C-1', employeeId: '200005', trackCode: 'T-DEV', level: 2, effectiveFrom: '2025-10-01' },
        { sourceRef: 'C-2', employeeId: '200006', trackCode: 'T-DEV', level: 3, effectiveFrom: '2025-10-01', expiresOn: null, conditional: true },
      ],
      legacyResults: [{ sourceRef: 'L-1', employeeId: '200005', trackCode: 'T-DEV', requestedLevel: 3, resultLevel: 2, score: 71.5, examDate: '2025-08-01', documentStatus: 'ผ่าน' }],
      expectations: [
        { sourceRef: 'E-1', cycleLabel: 'รอบทดลอง 2570', employeeId: '200005', trackCode: 'T-DEV', expectedLevel: 2 },
        { sourceRef: 'E-2', cycleLabel: 'รอบทดลอง 2570', employeeId: '200006', trackCode: 'T-DEV', expectedLevel: 2 },
        { sourceRef: 'E-3', cycleLabel: 'รอบทดลอง 2570', employeeId: '200007', trackCode: 'T-DEV', expectedLevel: 2 },
      ],
      idps: [{ sourceRef: 'I-1', expectationRef: 'E-1', text: 'แผนเดิมจากระบบเก่า' }],
      plans: [
        {
          sourceRef: 'P-1',
          cycleLabel: 'รอบทดลอง 2570',
          supervisorEmployeeId: '200003',
          state: 'approved',
          basket: ['การออกแบบ API แบบ REST'],
          skills: [
            { trackCode: 'T-DEV', competencyCode: 'DEMO-C2', skillTitle: 'การเขียนชุดทดสอบอัตโนมัติ' },
            { trackCode: 'T-DEV', competencyCode: 'DEMO-C2', skillTitle: 'การออกแบบ API แบบ REST' },
            { trackCode: 'T-DEV', competencyCode: 'DEMO-C1', skillTitle: 'การสื่อสารกับผู้ใช้งาน' },
            { trackCode: 'T-DEV', competencyCode: 'DEMO-C1', skillTitle: 'การเก็บความต้องการ' },
          ],
        },
      ],
    }
    await fails(sup, 'POST', '/hr/cutover/import', { bundle, dryRun: true }, 403)
    await fails(viewer, 'POST', '/hr/cutover/import', { bundle, dryRun: true }, 403)
    expect((await ok<CutoverResult>(hr, 'POST', '/hr/cutover/import', { bundle: { ...bundle, format: 'x' }, dryRun: true })).fileError).toBe('wrong_format')
    // At most 5,000 rows a section (L4).
    const many = Array.from({ length: 5001 }, (_, i) => ({ sourceRef: `L-${i}`, employeeId: '200005' }))
    expect((await ok<CutoverResult>(hr, 'POST', '/hr/cutover/import', { bundle: { ...bundle, legacyResults: many }, dryRun: true })).fileError).toBe('too_large')
    // An approved plan passes the same completeness check as an approval in Yoda, in the dry run too (L1).
    const thin = { ...bundle, plans: [{ ...bundle.plans[0]!, skills: bundle.plans[0]!.skills.slice(0, 1) }] }
    const incomplete = await ok<CutoverResult>(hr, 'POST', '/hr/cutover/import', { bundle: thin, dryRun: true })
    expect(incomplete.errors).toEqual([{ section: 'plans', index: 0, code: 'plan_incomplete', value: 'skills:T-DEV:DEMO-C1 skills:T-DEV:DEMO-C2' }])
    expect(incomplete.counts.plans).toMatchObject({ create: 0, error: 1 })
    expect(await ok<CutoverResult>(hr, 'POST', '/hr/cutover/import', { bundle: thin, dryRun: false, commandId: randomUUID() })).toMatchObject({ applied: false })
    expect(await (await testDb()).select().from(certifications)).toHaveLength(0)
    const dry = await ok<CutoverResult>(hr, 'POST', '/hr/cutover/import', { bundle, dryRun: true })
    expect(dry.counts).toMatchObject({
      certifications: { create: 2 },
      legacyResults: { create: 1 },
      expectations: { create: 2, conflict: 1 },
      idps: { create: 1 },
      plans: { create: 1 },
    })
    expect(dry.conflicts).toEqual([{ section: 'expectations', index: 2, code: 'expectation_exists' }])
    expect(dry.people).toEqual({ named: 4, linked: 4, notLinked: 0 })
    // A refused row refuses the whole apply.
    const broken = { ...bundle, legacyResults: [...bundle.legacyResults, { sourceRef: 'L-2', employeeId: '999999' }] }
    const no = await ok<CutoverResult>(hr, 'POST', '/hr/cutover/import', { bundle: broken, dryRun: false, commandId: randomUUID() })
    expect(no).toMatchObject({ applied: false, errors: [{ section: 'legacyResults', index: 1, code: 'unknown_employee', value: '999999' }] })
    expect(await (await testDb()).select().from(legacyResults)).toHaveLength(0)
    const cmd = randomUUID()
    const done = await ok<CutoverResult>(hr, 'POST', '/hr/cutover/import', { bundle, dryRun: false, commandId: cmd })
    expect(done.applied).toBe(true)
    expect(await ok<CutoverResult>(hr, 'POST', '/hr/cutover/import', { bundle, dryRun: false, commandId: cmd })).toEqual(done)
    // A re-run with a new command adds nothing.
    const again = await ok<CutoverResult>(hr, 'POST', '/hr/cutover/import', { bundle, dryRun: false, commandId: randomUUID() })
    expect(again.counts).toMatchObject({ certifications: { create: 0, unchanged: 2 }, expectations: { create: 0, unchanged: 2, conflict: 1 }, idps: { unchanged: 1 }, plans: { unchanged: 1 }, legacyResults: { unchanged: 1 } })
    // What arrived: unverified certifications (the expectation's level stays unknown), the IDP text, the approved plan.
    const certs = await ok<{ certifications: Certification[]; legacyResults: LegacyResult[] }>(dev, 'GET', `/hr/staff/${ids.dev}/certifications`)
    expect(certs.certifications[0]).toMatchObject({ basis: 'import', verified: false, status: 'pending_verification', expiresOn: null })
    expect(certs.legacyResults[0]).toMatchObject({ resultLevel: 2, score: 71.5, documentStatus: 'ผ่าน' })
    const p = await plan(sup, c.id)
    expect(p).toMatchObject({ state: 'approved', approvedBy: 'ปรียา บุคคล', selfApproved: false })
    // The importer recorded the certifications: verifying them is someone else's (M1).
    expect((await (await testDb()).select().from(certifications)).map((x) => x.createdBy)).toEqual([hr.id, hr.id])
    expect(p.basket.map((s) => s.title)).toEqual(['การออกแบบ API แบบ REST'])
    const devRow = p.members.find((m) => m.staffId === ids.dev)!
    expect(devRow.expectation).toMatchObject({ seq: 1, expectedLevel: 2, basis: 'unknown', setBy: null })
    expect(devRow.idp).toMatchObject({ humanText: 'แผนเดิมจากระบบเก่า', stale: false })
    expect(devRow.certification.status).toBe('pending_verification')
    // other's expectation set in Yoda stays as it was.
    const otherExp = await (await testDb()).select().from(expectations).where(eq(expectations.staffId, ids.other!))
    expect(otherExp.map((e) => [e.seq, e.expectedLevel, e.setByRole])).toEqual([[1, 1, 'supervisor']])
    // One audit row per item, naming the person.
    const items = await (await testDb()).select().from(hrAudit).where(eq(hrAudit.reason, 'cut-over import'))
    expect(items.filter((i) => i.action === 'cert_create').map((i) => i.subjectStaffId).sort()).toEqual([ids.dev, ids.dev2].sort())
    expect(items.filter((i) => i.action === 'expectation_set')).toHaveLength(2)
    expect(items.filter((i) => i.action === 'cutover_import' && i.objectKind === 'import')).toHaveLength(2) // one per applied run
    await refused((await testDb()).execute(sql`delete from legacy_results`), /append-only/)
  })
})

/** The rest of a complete plan after DEMO-C2 got one skill: a second one, and two for DEMO-C1. */
async function completePlanSkills(cycleId: string, version: number): Promise<TeamPlan> {
  const p = await ok<TeamPlan>(sup, 'PUT', '/hr/plans/mine/skills', { cycleId, version, trackId: ids['T-DEV'], competencyCode: 'DEMO-C2', skillIds: [ids['การออกแบบ API แบบ REST'], ids['การเขียนชุดทดสอบอัตโนมัติ']] })
  return ok<TeamPlan>(sup, 'PUT', '/hr/plans/mine/skills', { cycleId, version: p.version, trackId: ids['T-DEV'], competencyCode: 'DEMO-C1', skillIds: [ids['การสื่อสารกับผู้ใช้งาน'], ids['การเก็บความต้องการ']] })
}
