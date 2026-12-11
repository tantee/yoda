import type {
  CalendarEvent,
  CalendarFeedCreated,
  CatalogueImportResult,
  CertPolicy,
  CompetencyContext,
  Cycle,
  CycleDetail,
  DuplicateCheckResult,
  HrAuditEntry,
  RubricDetail,
  RubricVersion,
  SkillAiDraft,
  SkillDetail,
  SkillReceipt,
  SkillReleaseDetail,
  SkillSummary,
  StaffDetail,
} from '@yoda/shared'
import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hrAudit, notifications, rubricVersions, skillRevisions } from '../src/db/schema.js'
import { meetingTools } from '../src/meetings/tools.js'
import { hrDeadlineReminders } from '../src/staff/cycles.js'
import { bangkokDate } from '../src/status/health.js'
import { addDays } from '../src/timesheet/service.js'
import { resetDb, testDb, linkOwnRecord } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

/**
 * บุคลากรและสมรรถนะ, phase 2 (docs/design/staff-management-proposal.md §7.1, §9, §12): the catalogue, the skill
 * registry, cycles and releases, per role; versioning, receipts and immutability; the HR AI guards. Every catalogue
 * value here is synthetic (D11).
 */

let app: FastifyInstance
let boss: Who // Yoda administrator, no HR grant
let hr: Who // HR admin
let viewer: Who // HR viewer
let sup: Who // supervisor of dev
let sup2: Who // supervisor of other
let dev: Who // staff member
let other: Who // staff member
let nurse: Who // requester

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
/** The database refuses a write (a trigger): Drizzle wraps the message in the error's cause. */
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
    { code: 'DEMO-C1', titleTh: 'การวิเคราะห์ความต้องการ', titleEn: 'Requirements analysis' },
    { code: 'DEMO-C2', titleTh: 'การพัฒนาซอฟต์แวร์', titleEn: 'Software development' },
    { code: 'DEMO-C3', titleTh: 'การดูแลระบบ', titleEn: 'Operations' },
  ],
  tracks: [
    { code: 'T-DEV', nameTh: 'นักพัฒนาระบบ', groupCode: 'G1', maxLevel: 4 },
    { code: 'T-OPS', nameTh: 'ผู้ดูแลระบบ', groupCode: 'G1', maxLevel: 3 },
  ],
  rubric: {
    label: 'เกณฑ์ทดลอง 1',
    requirements: [
      { trackCode: 'T-DEV', competencyCode: 'DEMO-C2', careerLevel: 1, requiredLevel: 1 },
      { trackCode: 'T-DEV', competencyCode: 'DEMO-C2', careerLevel: 2, requiredLevel: 2 },
    ],
    criteria: [{ competencyCode: 'DEMO-C2', level: 1, code: 'CR-1', title: 'มีโค้ดที่ผ่านการตรวจ', rule: { count: 1 } }],
    thresholds: [{ competencyCode: 'DEMO-C2', level: 1, minPercent: 60, operator: '>=' }],
  },
  policy: { label: 'นโยบายทดลอง', rules: { validityYears: { '1': null, '2': null, '3': 2, '4': 2 }, renewOnMajorUpdate: true, failStepDown: true, mandatorySitting: false } },
  skills: [
    { kind: 'hard', title: 'การออกแบบ API แบบ REST', description: 'ออกแบบ API', fcLinks: [{ code: 'DEMO-C2', rationale: 'ส่วนเชื่อมต่อ' }], levels: [{ level: 1, expectation: 'ใช้ API ตามเอกสาร', evidence: ['โค้ด'] }] },
    { kind: 'soft', title: 'การสื่อสารกับผู้ใช้งาน', fcLinks: [{ code: 'DEMO-C1' }] },
  ],
}

/** Draft model endpoints (what the gateway reports): a self-hosted server on a private address, and a cloud service. */
const LOCAL = { provider: 'local', type: 'ollama' as const, url: 'http://192.168.1.20:11434/v1', selfHostedType: true, modelId: 'local:qwen3:32b' }
const CLOUD = { provider: 'openai', type: 'openai' as const, url: 'https://api.openai.com/v1', selfHostedType: false, modelId: 'openai:gpt-5' }

const content = (title: string, extra: Record<string, unknown> = {}) => ({ kind: 'hard', title, description: `${title} (คำอธิบาย)`, fcLinks: [{ code: 'DEMO-C2', rationale: '' }], levels: [], ...extra })

async function enrol(): Promise<Record<string, string>> {
  const ids: Record<string, string> = {}
  await ok(boss, 'PUT', '/admin/staff-module', { enabled: true })
  await ok(boss, 'POST', '/hr/grants', { personId: hr.id, grant: 'hr_admin' }, 201)
  for (const [key, who, emp] of [
    ['hr', hr, '100001'],
    ['viewer', viewer, '100002'],
    ['sup', sup, '100003'],
    ['sup2', sup2, '100004'],
    ['dev', dev, '100005'],
    ['other', other, '100006'],
  ] as const) {
    ids[key] = (await ok<StaffDetail>(hr, 'POST', '/hr/staff', { employeeId: emp, name: key, ...(who !== hr && { personId: who.id }) }, 201)).id
    if (who === hr) await linkOwnRecord(ids[key]!, hr.id)
  }
  await ok(hr, 'POST', `/hr/staff/${ids.dev}/supervisor`, { supervisorId: ids.sup, validFrom: addDays(today(), -30) })
  await ok(hr, 'POST', `/hr/staff/${ids.other}/supervisor`, { supervisorId: ids.sup2, validFrom: addDays(today(), -30) })
  await ok(hr, 'POST', '/hr/grants', { personId: viewer.id, grant: 'hr_viewer' }, 201)
  return ids
}

async function importBundle(bundle: unknown = BUNDLE): Promise<CatalogueImportResult> {
  return ok<CatalogueImportResult>(hr, 'POST', '/hr/catalogue/import', { bundle, dryRun: false, commandId: randomUUID() })
}

/** A published cycle whose skill revision window is open today. */
async function openWindow(label = 'รอบทดลอง 2570'): Promise<CycleDetail> {
  const c = await ok<Cycle>(hr, 'POST', '/hr/cycles', { label, assessmentFy: 2027, certificationFy: 2028 }, 201)
  return ok<CycleDetail>(hr, 'POST', `/hr/cycles/${c.id}/timeline`, {
    version: c.version,
    phases: [
      { phase: 'skill_revision', opensOn: addDays(today(), -5), closesOn: addDays(today(), 10) },
      { phase: 'portfolio', opensOn: addDays(today(), 20), closesOn: addDays(today(), 60) },
    ],
  })
}

const skillByTitle = async (who: Who, title: string) => (await ok<SkillSummary[]>(who, 'GET', '/hr/skills')).find((s) => s.title === title)

describe('competency catalogue, skills and cycles (phase 2)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    app = await makeApp()
    boss = await login(app, 'boss')
    hr = await login(app, 'hr', { staff: true, name: 'ปรียา บุคคล' })
    viewer = await login(app, 'viewer', { staff: true, name: 'ธนา บริการ' })
    sup = await login(app, 'sup', { staff: true, name: 'กมล วิชาการ' })
    sup2 = await login(app, 'sup2', { staff: true, name: 'วรา ระบบดี' })
    dev = await login(app, 'dev', { staff: true, name: 'สมใจ ทดสอบ' })
    other = await login(app, 'other', { staff: true, name: 'นภา ข้อมูล' })
    nurse = await login(app, 'nurse1')
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await app.close()
  })

  it('answers 404 while the module is off, to requesters, and to a Yoda admin with no grant; staff read but never write', async () => {
    for (const url of ['/hr/competencies', '/hr/skills', '/hr/cycles', '/hr/competency/context']) expect((await call(dev, 'GET', url)).statusCode, url).toBe(404)
    await enrol()
    await importBundle()
    for (const who of [nurse, boss]) {
      for (const url of ['/hr/competencies', '/hr/tracks', '/hr/rubrics', '/hr/policies', '/hr/skills', '/hr/cycles', '/hr/releases', '/hr/catalogue/export']) {
        expect((await call(who, 'GET', url)).statusCode, url).toBe(404)
      }
    }
    expect(await ok<{ code: string }[]>(dev, 'GET', '/hr/competencies')).toHaveLength(3)
    expect(await ok<unknown[]>(dev, 'GET', '/hr/tracks')).toHaveLength(2)
    expect(await ok<CertPolicy[]>(dev, 'GET', '/hr/policies')).toHaveLength(1)
    // Staff, supervisors and HR viewers never write the catalogue, cycles or releases.
    for (const who of [dev, sup, viewer]) {
      await fails(who, 'POST', '/hr/competencies', { code: 'X1', titleTh: 'x' }, 403)
      await fails(who, 'POST', '/hr/cycles', { label: 'x', assessmentFy: 2027, certificationFy: 2028 }, 403)
      await fails(who, 'POST', '/hr/catalogue/import', { bundle: BUNDLE, dryRun: true }, 403)
    }
    await fails(dev, 'GET', '/hr/catalogue/export', undefined, 403)
    const ctx = await ok<CompetencyContext>(dev, 'GET', '/hr/competency/context')
    expect(ctx).toMatchObject({ manage: false, reader: false, canDraft: false, window: null })
  })

  it('imports a bundle: dry run, apply, the same command again returns the first result, and errors refuse it all', async () => {
    await enrol()
    const dry = await ok<CatalogueImportResult>(hr, 'POST', '/hr/catalogue/import', { bundle: BUNDLE, dryRun: true })
    expect(dry.counts).toMatchObject({ competencies: { create: 3 }, tracks: { create: 2 }, rubric: { create: 1 }, policy: { create: 1 }, skills: { create: 2 } })
    expect(await ok<unknown[]>(hr, 'GET', '/hr/competencies')).toHaveLength(0)
    const commandId = randomUUID()
    const first = await ok<CatalogueImportResult>(hr, 'POST', '/hr/catalogue/import', { bundle: BUNDLE, dryRun: false, commandId })
    expect(first.applied).toBe(true)
    // A double submit gets the same answer and writes nothing more; other input under that id is refused.
    expect(await ok(hr, 'POST', '/hr/catalogue/import', { bundle: BUNDLE, dryRun: false, commandId })).toEqual(first)
    await fails(hr, 'POST', '/hr/catalogue/import', { bundle: { competencies: [] }, dryRun: false, commandId }, 409, 'command_mismatch')
    expect(await ok<unknown[]>(hr, 'GET', '/hr/skills')).toHaveLength(2)
    // Imported skills wait for approval (origin import), so staff do not see them yet.
    const skills = await ok<SkillSummary[]>(hr, 'GET', '/hr/skills')
    expect(skills.every((s) => s.state === 'draft' && s.draftOrigin === 'import')).toBe(true)
    expect(skills.map((s) => s.code)).toEqual(['SK-0001', 'SK-0002'])
    expect(await ok<unknown[]>(dev, 'GET', '/hr/skills')).toHaveLength(0)
    // Re-running the same bundle changes nothing.
    const again = await ok<CatalogueImportResult>(hr, 'POST', '/hr/catalogue/import', { bundle: BUNDLE, dryRun: true })
    expect(again.counts).toMatchObject({ competencies: { create: 0, update: 0, unchanged: 3 }, rubric: { unchanged: 1 }, policy: { unchanged: 1 }, skills: { unchanged: 2 } })
    // One bad row (an unknown competency) refuses the whole apply.
    const bad = { competencies: [{ code: 'DEMO-C4', titleTh: 'ใหม่' }], skills: [{ kind: 'hard', title: 'เครือข่าย', fcLinks: [{ code: 'DEMO-C9' }] }] }
    const check = await ok<CatalogueImportResult>(hr, 'POST', '/hr/catalogue/import', { bundle: bad, dryRun: true })
    expect(check.errors).toEqual([{ section: 'skills', index: 0, code: 'unknown_competency', value: 'DEMO-C9' }])
    await fails(hr, 'POST', '/hr/catalogue/import', { bundle: bad, dryRun: false }, 422, 'import_refused')
    expect(await ok<unknown[]>(hr, 'GET', '/hr/competencies')).toHaveLength(3)
    expect((await ok<CatalogueImportResult>(hr, 'POST', '/hr/catalogue/import', { bundle: [], dryRun: true })).fileError).toBe('not_an_object')
    const log = await ok<HrAuditEntry[]>(hr, 'GET', '/hr/audit')
    expect(log.filter((l) => l.action === 'catalogue_import')).toHaveLength(1)
  })

  it('exports the catalogue in the import format: the export imports back as unchanged', async () => {
    await enrol()
    await importBundle()
    const [rubric] = await ok<RubricVersion[]>(hr, 'GET', '/hr/rubrics')
    await ok(hr, 'POST', `/hr/rubrics/${rubric!.id}/state`, { state: 'approved' })
    for (const s of await ok<SkillSummary[]>(hr, 'GET', '/hr/skills')) await ok(hr, 'POST', `/hr/skills/${s.id}/decisions`, { decision: 'approve', version: s.version, commandId: randomUUID() })
    const bundle = await ok<Record<string, unknown>>(viewer, 'GET', '/hr/catalogue/export')
    const back = await ok<CatalogueImportResult>(hr, 'POST', '/hr/catalogue/import', { bundle, dryRun: true })
    expect(back.errors).toEqual([])
    expect(back.counts).toEqual({
      competencies: { create: 0, update: 0, unchanged: 3, error: 0 },
      tracks: { create: 0, update: 0, unchanged: 2, error: 0 },
      rubric: { create: 0, update: 0, unchanged: 1, error: 0 },
      policy: { create: 0, update: 0, unchanged: 1, error: 0 },
      skills: { create: 0, update: 0, unchanged: 2, error: 0 },
    })
  })

  it('keeps a rubric version immutable once approved; drafts are for HR readers only', async () => {
    await enrol()
    await importBundle()
    const [draft] = await ok<RubricVersion[]>(viewer, 'GET', '/hr/rubrics')
    expect(draft!.state).toBe('draft')
    expect(await ok<unknown[]>(dev, 'GET', '/hr/rubrics')).toHaveLength(0)
    await fails(dev, 'GET', `/hr/rubrics/${draft!.id}`, undefined, 404)
    await fails(hr, 'POST', `/hr/rubrics/${draft!.id}/state`, { state: 'retired' }, 409, 'rubric_not_approved')
    const approved = await ok<RubricDetail>(hr, 'POST', `/hr/rubrics/${draft!.id}/state`, { state: 'approved' })
    expect(approved).toMatchObject({ state: 'approved', approvedBy: 'ปรียา บุคคล', counts: { requirements: 2, criteria: 1, thresholds: 1 } })
    expect((await ok<RubricDetail>(dev, 'GET', `/hr/rubrics/${draft!.id}`)).thresholds).toEqual([{ competencyCode: 'DEMO-C2', variant: '', level: 1, minPercent: 60, operator: '>=' }])
    await fails(hr, 'POST', `/hr/rubrics/${draft!.id}/state`, { state: 'approved' }, 409, 'rubric_not_draft')
    // The database refuses changing an approved version or its rows, whoever asks.
    const db = await testDb()
    await expect(db.update(rubricVersions).set({ label: 'แก้' }).where(eq(rubricVersions.id, draft!.id))).rejects.toThrow()
    await expect(db.execute(sql`update rubric_criteria set title = 'แก้' where rubric_version_id = ${draft!.id}`)).rejects.toThrow()
    await expect(db.execute(sql`delete from track_requirements where rubric_version_id = ${draft!.id}`)).rejects.toThrow()
    await ok(hr, 'POST', `/hr/rubrics/${draft!.id}/state`, { state: 'retired', reason: 'ใช้ฉบับใหม่' })
    expect((await ok<RubricDetail>(dev, 'GET', `/hr/rubrics/${draft!.id}`)).state).toBe('retired')
  })

  it('versions policies: each change is a new version; the stored ones never change', async () => {
    await enrol()
    const rules = { validityYears: { '1': null, '2': null, '3': 2, '4': 2 }, renewOnMajorUpdate: false, failStepDown: true, mandatorySitting: true }
    await ok(hr, 'POST', '/hr/policies', { label: 'ฉบับ 1', rules }, 201)
    const v2 = await ok<CertPolicy>(hr, 'POST', '/hr/policies', { label: 'ฉบับ 2', rules: { ...rules, failStepDown: false } }, 201)
    expect(v2.version).toBe(2)
    expect((await ok<CertPolicy[]>(dev, 'GET', '/hr/policies')).map((p) => p.version)).toEqual([2, 1])
    await expect((await testDb()).execute(sql`update cert_policies set label = 'x'`)).rejects.toThrow()
  })

  it('lets supervisors draft and approve only in the skill revision window, never their own draft; staff see approved skills only', async () => {
    await enrol()
    await importBundle()
    // Out of window: a supervisor may read drafts but not write; an HR admin may at any time.
    expect(await ok<unknown[]>(sup, 'GET', '/hr/skills')).toHaveLength(2)
    await fails(sup, 'POST', '/hr/skills', { ...content('การเขียนชุดทดสอบ'), commandId: randomUUID() }, 409, 'window_closed')
    await fails(dev, 'POST', '/hr/skills', { ...content('การเขียนชุดทดสอบ'), commandId: randomUUID() }, 403)
    const cycle = await openWindow()
    const ctx = await ok<CompetencyContext>(sup, 'GET', '/hr/competency/context')
    expect(ctx).toMatchObject({ canDraft: true, window: { cycleId: cycle.id, closesOn: addDays(today(), 10) } })
    expect((await ok<CompetencyContext>(dev, 'GET', '/hr/competency/context')).canDraft).toBe(false)
    const made = await ok<SkillReceipt>(sup, 'POST', '/hr/skills', { ...content('การเขียนชุดทดสอบ'), commandId: randomUUID() }, 201)
    expect(made).toMatchObject({ code: 'SK-0003', state: 'draft' })
    // Cross-creator confirmation: not one's own draft.
    await fails(sup, 'POST', `/hr/skills/${made.skillId}/decisions`, { decision: 'approve', version: made.version, commandId: randomUUID() }, 409, 'own_draft')
    expect((await ok<SkillDetail>(sup, 'GET', `/hr/skills/${made.skillId}`)).ownDraft).toBe(true)
    // Staff never see a skill before it is approved.
    await fails(dev, 'GET', `/hr/skills/${made.skillId}`, undefined, 404)
    const approved = await ok<SkillReceipt>(sup2, 'POST', `/hr/skills/${made.skillId}/decisions`, { decision: 'approve', version: made.version, reason: 'ตรวจแล้ว', commandId: randomUUID() })
    expect(approved.state).toBe('approved')
    const seen = await ok<SkillDetail>(dev, 'GET', `/hr/skills/${made.skillId}`)
    expect(seen).toMatchObject({ state: 'approved', currentSeq: 1, draft: null, revisions: [], decisions: [] })
    const full = await ok<SkillDetail>(viewer, 'GET', `/hr/skills/${made.skillId}`)
    expect(full.decisions).toEqual([expect.objectContaining({ decision: 'approve', actorName: 'วรา ระบบดี', actorRole: 'supervisor', revisionSeq: 1, reason: 'ตรวจแล้ว' })])
    // A new draft of an approved skill: staff keep seeing the approved text (and not that a draft waits).
    const rev = await ok<SkillReceipt>(sup2, 'POST', `/hr/skills/${made.skillId}/revisions`, { ...content('การเขียนชุดทดสอบอัตโนมัติ'), version: approved.version, reason: 'เปลี่ยนชื่อ', commandId: randomUUID() })
    const staffView = (await ok<SkillSummary[]>(dev, 'GET', '/hr/skills')).find((s) => s.id === made.skillId)!
    expect(staffView).toMatchObject({ title: 'การเขียนชุดทดสอบ', draftSeq: null })
    expect((await ok<SkillSummary[]>(sup, 'GET', '/hr/skills')).find((s) => s.id === made.skillId)).toMatchObject({ draftSeq: 2 })
    await ok(sup, 'POST', `/hr/skills/${made.skillId}/decisions`, { decision: 'approve', version: rev.version, commandId: randomUUID() })
    const renamed = await ok<SkillDetail>(dev, 'GET', `/hr/skills/${made.skillId}`)
    expect(renamed).toMatchObject({ title: 'การเขียนชุดทดสอบอัตโนมัติ', currentSeq: 2, aliases: ['การเขียนชุดทดสอบ'] })
    // Retiring a skill is an HR admin's.
    await fails(sup, 'POST', `/hr/skills/${made.skillId}/decisions`, { decision: 'obsolete', version: renamed.version, commandId: randomUUID() }, 403)
    await ok(hr, 'POST', `/hr/skills/${made.skillId}/decisions`, { decision: 'obsolete', version: renamed.version, reason: 'ไม่ใช้แล้ว', commandId: randomUUID() })
    await fails(dev, 'GET', `/hr/skills/${made.skillId}`, undefined, 404)
  })

  it('refuses a stale version, returns the first receipt for a repeated command, and keeps revisions and decisions append-only', async () => {
    await enrol()
    await importBundle()
    const s = (await skillByTitle(hr, 'การออกแบบ API แบบ REST'))!
    const commandId = randomUUID()
    const body = { ...content('การออกแบบ API แบบ REST', { description: 'ฉบับปรับปรุง' }), version: s.version, reason: 'ปรับ', commandId }
    const first = await ok<SkillReceipt>(hr, 'POST', `/hr/skills/${s.id}/revisions`, body)
    expect(await ok<SkillReceipt>(hr, 'POST', `/hr/skills/${s.id}/revisions`, body)).toEqual(first)
    // Someone else's id, or other input under it, is refused.
    await fails(viewer, 'POST', `/hr/skills/${s.id}/revisions`, body, 403)
    await fails(hr, 'POST', `/hr/skills/${s.id}/revisions`, { ...body, reason: 'อื่น' }, 409, 'command_mismatch')
    // Two people editing the same version: the second gets a conflict, not a silent overwrite.
    await fails(hr, 'POST', `/hr/skills/${s.id}/revisions`, { ...body, description: 'อีกแบบ', commandId: randomUUID() }, 409, 'version_conflict')
    const decide = { decision: 'approve', version: first.version, commandId: randomUUID() }
    const approved = await ok<SkillReceipt>(hr, 'POST', `/hr/skills/${s.id}/decisions`, decide)
    expect(await ok<SkillReceipt>(hr, 'POST', `/hr/skills/${s.id}/decisions`, decide)).toEqual(approved)
    await fails(hr, 'POST', `/hr/skills/${s.id}/decisions`, { ...decide, commandId: randomUUID() }, 409, 'version_conflict')
    await fails(hr, 'POST', `/hr/skills/${s.id}/decisions`, { decision: 'cancel_draft', version: approved.version, commandId: randomUUID() }, 409, 'no_draft')
    await fails(hr, 'POST', `/hr/skills/${s.id}/revisions`, { ...body, description: 'ฉบับปรับปรุง', version: approved.version, commandId: randomUUID() }, 409, 'no_change')
    const detail = await ok<SkillDetail>(hr, 'GET', `/hr/skills/${s.id}`)
    expect(detail.revisions.map((r) => r.seq)).toEqual([2, 1])
    expect(detail.decisions).toHaveLength(1)
    const db = await testDb()
    await refused(db.update(skillRevisions).set({ title: 'แก้' }).where(eq(skillRevisions.skillId, s.id)), /append-only/)
    await refused(db.execute(sql`delete from skill_decisions`), /append-only/)
    // Cancelling the only draft of a never-approved skill cancels the skill.
    const other = (await skillByTitle(hr, 'การสื่อสารกับผู้ใช้งาน'))!
    expect((await ok<SkillReceipt>(hr, 'POST', `/hr/skills/${other.id}/decisions`, { decision: 'cancel_draft', version: other.version, commandId: randomUUID() })).state).toBe('cancelled')
  })

  it('finds similar skills by trigram and merges with an explicit survivor, keeping the merged names as aliases', async () => {
    await enrol()
    await importBundle()
    for (const s of await ok<SkillSummary[]>(hr, 'GET', '/hr/skills')) await ok(hr, 'POST', `/hr/skills/${s.id}/decisions`, { decision: 'approve', version: s.version, commandId: randomUUID() })
    await openWindow()
    const dup = await ok<SkillReceipt>(sup, 'POST', '/hr/skills', { ...content('ออกแบบ API แบบ REST สำหรับระบบภายใน'), commandId: randomUUID() }, 201)
    const check = await ok<DuplicateCheckResult>(sup, 'POST', '/hr/skills/duplicates', { title: 'การออกแบบ API' })
    expect(check.ai).toBe('not_asked')
    expect(check.candidates.map((c) => c.title)).toEqual(expect.arrayContaining(['การออกแบบ API แบบ REST', 'ออกแบบ API แบบ REST สำหรับระบบภายใน']))
    expect(check.candidates.map((c) => c.title)).not.toContain('การสื่อสารกับผู้ใช้งาน')
    await fails(dev, 'POST', '/hr/skills/duplicates', { title: 'API' }, 403)
    const survivor = (await skillByTitle(hr, 'การออกแบบ API แบบ REST'))!
    // N5: a merged skill's draft title never becomes an alias (aliases are searchable by all staff).
    const approvedDup = await ok<SkillReceipt>(hr, 'POST', `/hr/skills/${dup.skillId}/decisions`, { decision: 'approve', version: dup.version, commandId: randomUUID() })
    const drafted = await ok<SkillReceipt>(sup, 'POST', `/hr/skills/${dup.skillId}/revisions`, { ...content('ชื่อร่างที่ยังไม่อนุมัติ'), version: approvedDup.version, reason: 'ลองชื่อใหม่', commandId: randomUUID() })
    Object.assign(dup, { version: drafted.version })
    await fails(sup, 'POST', `/hr/skills/${dup.skillId}/merge`, { intoId: survivor.id, version: dup.version, reason: 'ซ้ำ', commandId: randomUUID() }, 403)
    await fails(hr, 'POST', `/hr/skills/${dup.skillId}/merge`, { intoId: dup.skillId, version: dup.version, reason: 'ซ้ำ', commandId: randomUUID() }, 409, 'merge_target')
    const merged = await ok<SkillReceipt>(hr, 'POST', `/hr/skills/${dup.skillId}/merge`, { intoId: survivor.id, version: dup.version, reason: 'ซ้ำ', commandId: randomUUID() })
    expect(merged.state).toBe('merged')
    const after = await ok<SkillDetail>(hr, 'GET', `/hr/skills/${survivor.id}`)
    expect(after.aliases).toEqual(['ออกแบบ API แบบ REST สำหรับระบบภายใน'])
    expect((await ok<SkillSummary[]>(dev, 'GET', '/hr/skills?q=ยังไม่อนุมัติ')).map((s) => s.id)).toEqual([])
    expect((await ok<SkillDetail>(hr, 'GET', `/hr/skills/${dup.skillId}`)).mergedInto).toMatchObject({ id: survivor.id, code: survivor.code })
    // A merged skill drops out of the duplicate check; its name still finds the survivor (alias).
    const again = await ok<DuplicateCheckResult>(hr, 'POST', '/hr/skills/duplicates', { title: 'ออกแบบ API แบบ REST สำหรับระบบภายใน' })
    expect(again.candidates.map((c) => c.id)).toEqual([survivor.id])
    expect((await ok<SkillSummary[]>(dev, 'GET', '/hr/skills?q=ระบบภายใน')).map((s) => s.id)).toEqual([survivor.id])
  })

  it('guards the AI skill draft: off by default, self-hosted only refuses a cloud model, no person in the prompt, foreign codes dropped', async () => {
    await enrol()
    await importBundle()
    await openWindow()
    const ask = { title: 'การทดสอบประสิทธิภาพ', kind: 'hard' }
    await fails(sup, 'POST', '/hr/skills/ai-draft', ask, 409, 'hr_ai_off')
    expect((await ok<CompetencyContext>(sup, 'GET', '/hr/competency/context')).aiBlock).toBe('off')
    // Only a Yoda administrator sets HR AI (D7); the default model setting is self-hosted only.
    await fails(hr, 'PUT', '/admin/hr-ai', { enabled: true, model: 'department' }, 403)
    expect(await ok(boss, 'GET', '/admin/hr-ai')).toMatchObject({ enabled: false, model: 'self_hosted', draftSelfHosted: false })
    await ok(boss, 'PUT', '/admin/hr-ai', { enabled: true, model: 'self_hosted' })
    await fails(sup, 'POST', '/hr/skills/ai-draft', ask, 409, 'hr_ai_self_hosted_only')
    const generate = vi.spyOn(app.deps.ai, 'generateObject').mockResolvedValue({
      model: 'ollama:demo',
      object: {
        kind: 'hard',
        description: 'วัดและปรับประสิทธิภาพของระบบ',
        fcLinks: [
          { code: 'DEMO-C2', rationale: 'งานพัฒนา' },
          { code: 'RAMA-X1', rationale: 'ไม่มีในรายการ' },
        ],
        levels: [
          { level: 2, expectation: 'วัดเวลาตอบสนอง', evidence: ['รายงานผลทดสอบ'] },
          { level: 1, expectation: 'ใช้เครื่องมือทดสอบ', evidence: [] },
        ],
      },
    } as never)
    // A self-hosted draft model (a self-hosted provider type on a private address) passes "self-hosted only".
    const endpoint = vi.spyOn(app.deps.ai, 'endpoint').mockReturnValue(LOCAL)
    const draft = await ok<SkillAiDraft>(sup, 'POST', '/hr/skills/ai-draft', ask)
    expect(draft.dropped).toEqual(['RAMA-X1'])
    expect(draft.content.fcLinks).toEqual([{ code: 'DEMO-C2', rationale: 'งานพัฒนา' }])
    expect(draft.content.levels.map((l) => l.level)).toEqual([1, 2])
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ job: 'draft', feature: 'hr-skill-draft', billing: { department: true }, noRedirect: true }))
    // No names, usernames or employee IDs reach the model (D8).
    const sent = JSON.stringify(generate.mock.calls[0]![0])
    for (const leak of ['กมล', 'วิชาการ', '100003', 'สมใจ', '100005', 'ปรียา', 'วรา']) expect(sent.includes(leak), leak).toBe(false)
    // Saving it with its receipt marks the draft revision as AI-drafted; it still needs approving.
    const saved = await ok<SkillReceipt>(sup, 'POST', '/hr/skills', { ...draft.content, aiReceiptId: draft.receiptId, commandId: randomUUID() }, 201)
    expect((await ok<SkillDetail>(sup, 'GET', `/hr/skills/${saved.skillId}`))).toMatchObject({ state: 'draft', draftOrigin: 'ai' })
    await fails(sup2, 'POST', '/hr/skills', { ...draft.content, title: 'อื่น', aiReceiptId: draft.receiptId, commandId: randomUUID() }, 409, 'bad_ai_receipt')
    const [receipt] = await (await testDb()).select().from(hrAudit).where(and(eq(hrAudit.id, draft.receiptId), eq(hrAudit.action, 'skill_ai')))
    expect(receipt!.after).toMatchObject({ model: 'ollama:demo', promptVersion: 'hr-skill-draft/1' })
    // A cloud draft model under "self-hosted only" is refused again; the department setting allows it, and HR admins are told.
    endpoint.mockReturnValue(CLOUD)
    await fails(sup, 'POST', '/hr/skills/ai-draft', ask, 409, 'hr_ai_self_hosted_only')
    await ok(boss, 'PUT', '/admin/hr-ai', { enabled: true, model: 'department' })
    await ok(sup, 'POST', '/hr/skills/ai-draft', ask)
    const told = await (await testDb()).select().from(notifications).where(and(eq(notifications.personId, hr.id), eq(notifications.kind, 'security_alert')))
    expect(told.some((n) => n.title.includes('AI ด้านบุคลากร'))).toBe(true)
    // Staff and out-of-window supervisors never reach the model.
    await fails(dev, 'POST', '/hr/skills/ai-draft', ask, 403)
    expect(generate).toHaveBeenCalledTimes(2)
  })

  it('asks the AI to compare duplicates only with opaque keys and keeps only verdicts for keys it sent', async () => {
    await enrol()
    await importBundle()
    await ok(boss, 'PUT', '/admin/hr-ai', { enabled: true, model: 'department' })
    const generate = vi.spyOn(app.deps.ai, 'generateObject').mockResolvedValue({
      model: 'm',
      object: { verdicts: [{ key: 'c1', verdict: 'same', reason: 'ขอบเขตเดียวกัน' }, { key: 'c9', verdict: 'different', reason: 'x' }] },
    } as never)
    const res = await ok<DuplicateCheckResult>(hr, 'POST', '/hr/skills/duplicates', { title: 'การออกแบบ API แบบ REST', ai: true })
    expect(res.ai).toBe('done')
    expect(res.candidates[0]).toMatchObject({ title: 'การออกแบบ API แบบ REST', verdict: 'same', verdictReason: 'ขอบเขตเดียวกัน' })
    expect(generate.mock.calls[0]![0]).toMatchObject({ feature: 'hr-skill-duplicate', noRedirect: true })
    const sent = generate.mock.calls[0]![0].prompt
    expect(sent).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/)
    expect(sent).not.toContain('SK-0001')
    generate.mockRejectedValue(new Error('down'))
    expect((await ok<DuplicateCheckResult>(hr, 'POST', '/hr/skills/duplicates', { title: 'การออกแบบ API แบบ REST', ai: true })).ai).toBe('failed')
  })

  it('publishes cycle timelines as revisions (a change needs a reason), shows them on calendars and moves states in order', async () => {
    await enrol()
    const c = await ok<Cycle>(hr, 'POST', '/hr/cycles', { label: 'รอบทดลอง', assessmentFy: 2027, certificationFy: 2028 }, 201)
    expect(c.state).toBe('draft')
    expect(await ok<unknown[]>(dev, 'GET', '/hr/cycles')).toHaveLength(0)
    await fails(dev, 'GET', `/hr/cycles/${c.id}`, undefined, 404)
    expect(await ok<unknown[]>(viewer, 'GET', '/hr/cycles')).toHaveLength(1)
    await fails(hr, 'POST', `/hr/cycles/${c.id}/timeline`, { version: c.version, phases: [{ phase: 'portfolio', opensOn: '2027-03-01', closesOn: '2027-02-01' }] }, 400)
    const phases = [
      { phase: 'skill_revision', opensOn: today(), closesOn: addDays(today(), 3) },
      { phase: 'certification_effective', opensOn: addDays(today(), 40), closesOn: addDays(today(), 40) },
    ]
    const one = await ok<CycleDetail>(hr, 'POST', `/hr/cycles/${c.id}/timeline`, { version: c.version, phases })
    expect(one).toMatchObject({ state: 'published', timelineRevision: 1 })
    await fails(hr, 'POST', `/hr/cycles/${c.id}/timeline`, { version: one.version, phases }, 409, 'reason_required')
    await fails(hr, 'POST', `/hr/cycles/${c.id}/timeline`, { version: c.version, phases, reason: 'x' }, 409, 'version_conflict')
    const two = await ok<CycleDetail>(hr, 'POST', `/hr/cycles/${c.id}/timeline`, { version: one.version, phases: [{ ...phases[0]!, closesOn: addDays(today(), 5) }, phases[1]], reason: 'เลื่อนตามมติที่ประชุม' })
    expect(two.revisions.map((r) => [r.revision, r.reason, r.publishedBy])).toEqual([
      [2, 'เลื่อนตามมติที่ประชุม', 'ปรียา บุคคล'],
      [1, '', 'ปรียา บุคคล'],
    ])
    expect((await ok<CycleDetail>(dev, 'GET', `/hr/cycles/${c.id}`)).phases[0]).toEqual({ phase: 'skill_revision', opensOn: today(), closesOn: addDays(today(), 5) })
    // Calendar markers: everyone in the directory, on their own calendar only.
    const q = `from=${today()}&to=${addDays(today(), 50)}`
    const mine = (await ok<CalendarEvent[]>(dev, 'GET', `/calendar?${q}&scope=me`)).filter((e) => e.kind === 'hr_deadline')
    expect(mine.map((e) => [e.start, e.hr?.phase, e.hr?.edge])).toEqual([
      [today(), 'skill_revision', 'opens'],
      [addDays(today(), 5), 'skill_revision', 'closes'],
      [addDays(today(), 40), 'certification_effective', 'opens'],
    ])
    const stranger = await login(app, 'stranger', { staff: true })
    expect((await ok<CalendarEvent[]>(stranger, 'GET', `/calendar?${q}&scope=me`)).filter((e) => e.kind === 'hr_deadline')).toEqual([])
    // State moves in order; a closed cycle's timeline is final, reopening needs a reason.
    await fails(hr, 'PATCH', `/hr/cycles/${c.id}`, { version: two.version, state: 'archived' }, 409, 'bad_move')
    const active = await ok<Cycle>(hr, 'PATCH', `/hr/cycles/${c.id}`, { version: two.version, state: 'active' })
    const closed = await ok<Cycle>(hr, 'PATCH', `/hr/cycles/${c.id}`, { version: active.version, state: 'closed' })
    await fails(hr, 'POST', `/hr/cycles/${c.id}/timeline`, { version: closed.version, phases, reason: 'x' }, 409, 'cycle_closed')
    await fails(hr, 'PATCH', `/hr/cycles/${c.id}`, { version: closed.version, state: 'active' }, 409, 'reason_required')
    await refused((await testDb()).execute(sql`update hr_cycle_phases set reason = 'x'`), /append-only/)
  })

  it('reminds the right people when a phase opens and before it closes, once', async () => {
    await enrol()
    const c = await ok<Cycle>(hr, 'POST', '/hr/cycles', { label: 'รอบทดลอง', assessmentFy: 2027, certificationFy: 2028 }, 201)
    await ok(hr, 'POST', `/hr/cycles/${c.id}/timeline`, {
      version: c.version,
      phases: [
        { phase: 'skill_revision', opensOn: today(), closesOn: addDays(today(), 10) },
        { phase: 'portfolio', opensOn: addDays(today(), -20), closesOn: addDays(today(), 3) },
      ],
    })
    expect(await hrDeadlineReminders(app.deps)).toBeGreaterThan(0)
    const db = await testDb()
    const got = async (who: Who) => (await db.select().from(notifications).where(and(eq(notifications.personId, who.id), eq(notifications.kind, 'hr_deadline')))).map((n) => n.title).sort()
    // The skill revision window is the supervisors' (and HR admins'); the portfolio closing soon is everyone's.
    expect(await got(sup)).toEqual(['อีก 3 วันปิดช่วงสะสมแฟ้มผลงาน', 'เปิดช่วงทบทวนทักษะแล้ว'].sort())
    expect(await got(hr)).toEqual(['อีก 3 วันปิดช่วงสะสมแฟ้มผลงาน', 'เปิดช่วงทบทวนทักษะแล้ว'].sort())
    expect(await got(dev)).toEqual(['อีก 3 วันปิดช่วงสะสมแฟ้มผลงาน'])
    expect(await got(nurse)).toEqual([])
    expect(await got(boss)).toEqual([])
    expect(await hrDeadlineReminders(app.deps)).toBe(0)
    // Off: nothing.
    await ok(boss, 'PUT', '/admin/staff-module', { enabled: false })
    expect(await hrDeadlineReminders(app.deps, new Date(Date.now() + 3 * 86_400_000))).toBe(0)
  })

  it('freezes a release once per cycle, immutable, with New / Updated / Obsolete against the previous one', async () => {
    await enrol()
    await importBundle()
    const approveAll = async () => {
      for (const s of (await ok<SkillSummary[]>(hr, 'GET', '/hr/skills')).filter((x) => x.draftSeq !== null)) {
        await ok(hr, 'POST', `/hr/skills/${s.id}/decisions`, { decision: 'approve', version: s.version, commandId: randomUUID() })
      }
    }
    await approveAll()
    const draftCycle = await ok<Cycle>(hr, 'POST', '/hr/cycles', { label: 'ร่าง', assessmentFy: 2026, certificationFy: 2027 }, 201)
    await fails(hr, 'POST', `/hr/cycles/${draftCycle.id}/release`, { commandId: randomUUID() }, 409, 'cycle_not_published')
    const c1 = await openWindow('รอบ 2569')
    const commandId = randomUUID()
    const r1 = await ok<SkillReleaseDetail>(hr, 'POST', `/hr/cycles/${c1.id}/release`, { commandId }, 201)
    expect(r1).toMatchObject({ count: 2, previous: null, counts: { new: 2, updated: 0, unchanged: 0, obsolete: 0 } })
    expect(await ok<SkillReleaseDetail>(hr, 'POST', `/hr/cycles/${c1.id}/release`, { commandId }, 201)).toEqual(r1)
    await fails(hr, 'POST', `/hr/cycles/${c1.id}/release`, { commandId: randomUUID() }, 409, 'already_frozen')
    await fails(sup, 'POST', `/hr/cycles/${c1.id}/release`, { commandId: randomUUID() }, 403)
    // Changes after the freeze do not touch it.
    const api = (await skillByTitle(hr, 'การออกแบบ API แบบ REST'))!
    const talk = (await skillByTitle(hr, 'การสื่อสารกับผู้ใช้งาน'))!
    await ok(hr, 'POST', `/hr/skills/${api.id}/revisions`, { ...content('การออกแบบ API แบบ REST', { description: 'ใหม่' }), version: api.version, commandId: randomUUID() })
    await ok(hr, 'POST', `/hr/skills/${talk.id}/decisions`, { decision: 'obsolete', version: talk.version, commandId: randomUUID() })
    await ok(hr, 'POST', '/hr/skills', { ...content('การเขียนชุดทดสอบ'), commandId: randomUUID() }, 201)
    await approveAll()
    expect((await ok<SkillReleaseDetail>(dev, 'GET', `/hr/releases/${r1.id}`)).items.map((i) => [i.title, i.seq])).toEqual([
      ['การออกแบบ API แบบ REST', 1],
      ['การสื่อสารกับผู้ใช้งาน', 1],
    ])
    const c2 = await openWindow('รอบ 2570')
    const r2 = await ok<SkillReleaseDetail>(hr, 'POST', `/hr/cycles/${c2.id}/release`, { commandId: randomUUID() }, 201)
    expect(r2.previous).toMatchObject({ id: r1.id, cycleLabel: 'รอบ 2569' })
    expect(r2.counts).toEqual({ new: 1, updated: 1, unchanged: 0, obsolete: 1 })
    expect(r2.items.map((i) => [i.title, i.change, i.previousSeq, i.seq])).toEqual([
      ['การออกแบบ API แบบ REST', 'updated', 1, 2],
      ['การเขียนชุดทดสอบ', 'new', null, 1],
    ])
    expect(r2.obsolete).toEqual([expect.objectContaining({ title: 'การสื่อสารกับผู้ใช้งาน', previousSeq: 1, mergedInto: null })])
    expect((await ok<Cycle[]>(dev, 'GET', '/hr/cycles')).find((x) => x.id === c2.id)!.releaseId).toBe(r2.id)
    await refused((await testDb()).execute(sql`update skill_releases set revision_ids = '{}'`), /append-only/)
  })

  it('M1: self-hosted means a private, loopback or allowed host and no Ollama cloud model; a draft model change while on is recorded and sent to HR admins', async () => {
    await enrol()
    await importBundle()
    await openWindow()
    const ask = { title: 'การทดสอบประสิทธิภาพ', kind: 'hard' }
    vi.spyOn(app.deps.ai, 'generateObject').mockResolvedValue({ model: 'm', object: { description: 'x', fcLinks: [], levels: [] } } as never)
    const endpoint = vi.spyOn(app.deps.ai, 'endpoint').mockReturnValue(LOCAL)
    await ok(boss, 'PUT', '/admin/hr-ai', { enabled: true, model: 'self_hosted' })
    expect(await ok(boss, 'GET', '/admin/hr-ai')).toMatchObject({ draftModel: 'local:qwen3:32b', draftHost: '192.168.1.20', draftSelfHosted: true, draftProblem: null, hosts: [] })
    await ok(sup, 'POST', '/hr/skills/ai-draft', ask)
    // A vLLM provider pointed at a cloud service: a self-hosted type is not enough.
    endpoint.mockReturnValue({ ...LOCAL, type: 'vllm', url: 'https://api.together.xyz/v1', modelId: 'local:Qwen/Qwen3-32B' })
    await fails(sup, 'POST', '/hr/skills/ai-draft', ask, 409, 'hr_ai_public_host')
    expect((await ok<CompetencyContext>(sup, 'GET', '/hr/competency/context')).aiBlock).toBe('public_host')
    expect(await ok(boss, 'GET', '/admin/hr-ai')).toMatchObject({ draftHost: 'api.together.xyz', draftSelfHosted: false, draftProblem: 'public_host' })
    // An Ollama cloud model on a local server.
    endpoint.mockReturnValue({ ...LOCAL, url: 'http://127.0.0.1:11434/v1', modelId: 'local:gpt-oss:120b-cloud' })
    await fails(sup, 'POST', '/hr/skills/ai-draft', ask, 409, 'hr_ai_cloud_model')
    // A compose service name counts only once the administrator allows it.
    endpoint.mockReturnValue({ ...LOCAL, url: 'http://ollama:11434/v1' })
    await fails(sup, 'POST', '/hr/skills/ai-draft', ask, 409, 'hr_ai_public_host')
    await fails(boss, 'PUT', '/admin/hr-ai', { enabled: true, model: 'self_hosted', hosts: ['http://ollama:11434'] }, 400)
    await ok(boss, 'PUT', '/admin/hr-ai', { enabled: true, model: 'self_hosted', hosts: ['Ollama'] })
    await ok(sup, 'POST', '/hr/skills/ai-draft', ask)
    // N2: an allow-list change is sent to the HR admins, naming the hosts and whether the draft host now counts.
    const hostNotes = async () => (await (await testDb()).select().from(notifications).where(eq(notifications.personId, hr.id))).filter((n) => n.title === 'รายชื่อเครื่องภายในของ AI ด้านบุคลากรเปลี่ยน')
    expect((await hostNotes()).map((n) => n.body)).toEqual([expect.stringMatching(/เพิ่ม ollama .*\(ollama\) นับเป็นเครื่องภายใน/)])
    await ok(boss, 'PUT', '/admin/hr-ai', { enabled: true, model: 'self_hosted', hosts: ['ollama'] })
    expect(await hostNotes()).toHaveLength(1)
    // Every change of the draft model while HR AI was on is in the access history and was sent to the HR admins, once each.
    const db = await testDb()
    // (Turning HR AI on records the model it starts with: that is not a change.)
    const rows = (await db.select().from(hrAudit).where(eq(hrAudit.action, 'ai_settings')).orderBy(hrAudit.createdAt)).filter((r) => r.reason === 'draft model changed while HR AI is on')
    expect(rows.map((r) => (r.after as { draft: { host: string; model: string } }).draft)).toEqual([
      expect.objectContaining({ host: 'api.together.xyz', problem: 'public_host' }),
      expect.objectContaining({ host: '127.0.0.1', problem: 'cloud_model' }),
      expect.objectContaining({ host: 'ollama', model: 'local:qwen3:32b', problem: 'public_host' }),
    ])
    expect(rows[0]!.before).toEqual({ draft: { provider: 'local', type: 'ollama', host: '192.168.1.20', model: 'local:qwen3:32b' } })
    const told = (await db.select().from(notifications).where(eq(notifications.personId, hr.id))).filter((n) => n.title === 'โมเดลร่างของ AI ด้านบุคลากรเปลี่ยน')
    expect(told).toHaveLength(3)
    expect(told.some((n) => n.body.includes('api.together.xyz'))).toBe(true)
    // An AI settings save checks too, with the administrator as actor; HR AI off records nothing.
    await ok(boss, 'PUT', '/admin/hr-ai', { enabled: false, model: 'self_hosted', hosts: ['ollama'] })
    endpoint.mockReturnValue(CLOUD)
    await ok(boss, 'GET', '/admin/hr-ai')
    expect((await db.select().from(hrAudit).where(eq(hrAudit.action, 'ai_settings'))).filter((r) => r.reason === 'draft model changed while HR AI is on')).toHaveLength(3)
  })

  it('L1, L2: cycle dates stay out of the AI calendar tool, out of feeds unless asked for, and off the calendar of people who left', async () => {
    const ids = await enrol()
    const c = await ok<Cycle>(hr, 'POST', '/hr/cycles', { label: 'รอบทดลอง', assessmentFy: 2027, certificationFy: 2028 }, 201)
    await ok(hr, 'POST', `/hr/cycles/${c.id}/timeline`, { version: c.version, phases: [{ phase: 'portfolio', opensOn: today(), closesOn: addDays(today(), 3) }] })
    const q = `from=${today()}&to=${addDays(today(), 5)}&scope=me`
    expect((await ok<CalendarEvent[]>(dev, 'GET', `/calendar?${q}`)).filter((e) => e.kind === 'hr_deadline')).toHaveLength(2)
    // The chat's my_calendar tool (the department's model) never gets them.
    const db = await testDb()
    const me = { id: dev.id, username: 'dev', displayName: 'สมใจ ทดสอบ', email: null, isAdmin: false, isStaff: true }
    const tools = (await meetingTools(db, me, [], { thai: true })) as Record<string, { execute: (input: unknown, opts: unknown) => Promise<unknown> }>
    const cal = (await tools.my_calendar!.execute({ from: today(), to: addDays(today(), 5) }, { toolCallId: 't', messages: [] })) as { events: { kind: string }[] }
    expect(cal.events.filter((e) => e.kind === 'hr_deadline')).toEqual([])
    // Feeds: only a `me` feed that asked for them.
    const feedBody = async (body: Record<string, unknown>) => {
      const { url } = await ok<CalendarFeedCreated>(dev, 'POST', '/me/calendar-feeds', body, 201)
      // Unfolded: long ICS lines are folded at 75 octets (Thai is 3 octets a letter).
      return (await app.inject({ method: 'GET', url: url.slice(url.indexOf('/cal/')) })).body.replace(/\r\n[ \t]/g, '')
    }
    expect(await feedBody({ scope: 'me' })).not.toContain('รอบทดลอง')
    expect(await feedBody({ scope: 'me', includeHr: true })).toContain('รอบทดลอง')
    await fails(dev, 'POST', '/me/calendar-feeds', { scope: 'project', projectId: randomUUID(), includeHr: true }, 400)
    // Someone who left keeps their (linked) record but no longer gets the cycle's dates.
    const d = await ok<StaffDetail>(hr, 'GET', `/hr/staff/${ids.dev}`)
    await ok(hr, 'PATCH', `/hr/staff/${ids.dev}`, { version: d.version, employment: 'left', leftOn: today(), reason: 'ลาออก' })
    expect((await ok<CalendarEvent[]>(dev, 'GET', `/calendar?${q}`)).filter((e) => e.kind === 'hr_deadline')).toEqual([])
    expect(await feedBody({ scope: 'me', includeHr: true })).not.toContain('รอบทดลอง')
  })

  it('L3, L4, L5: staff search approved names only; only the author or an HR admin cancels a draft, HR admins reopen; self-approval is marked', async () => {
    await enrol()
    await importBundle()
    await openWindow()
    const made = await ok<SkillReceipt>(sup, 'POST', '/hr/skills', { ...content('การวางแผนกู้คืนระบบ'), commandId: randomUUID() }, 201)
    // L3: the draft's title is not findable by staff, even by searching for it.
    expect(await ok<SkillSummary[]>(dev, 'GET', `/hr/skills?q=${encodeURIComponent('กู้คืน')}`)).toEqual([])
    expect((await ok<SkillSummary[]>(sup2, 'GET', `/hr/skills?q=${encodeURIComponent('กู้คืน')}`)).map((s) => s.id)).toEqual([made.skillId])
    const api = (await skillByTitle(hr, 'การออกแบบ API แบบ REST'))!
    const a1 = await ok<SkillReceipt>(hr, 'POST', `/hr/skills/${api.id}/decisions`, { decision: 'approve', version: api.version, commandId: randomUUID() })
    await ok(sup, 'POST', `/hr/skills/${api.id}/revisions`, { ...content('การออกแบบ API แบบ GraphQL'), version: a1.version, commandId: randomUUID() })
    expect(await ok<SkillSummary[]>(dev, 'GET', `/hr/skills?q=${encodeURIComponent('GraphQL')}`)).toEqual([])
    expect((await ok<SkillSummary[]>(dev, 'GET', `/hr/skills?q=${encodeURIComponent('REST')}`)).map((s) => s.id)).toEqual([api.id])
    // L4: another supervisor cannot cancel it; the author can, an HR admin can.
    await fails(sup2, 'POST', `/hr/skills/${made.skillId}/decisions`, { decision: 'cancel_draft', version: made.version, commandId: randomUUID() }, 409, 'cancel_not_own')
    const cancelled = await ok<SkillReceipt>(sup, 'POST', `/hr/skills/${made.skillId}/decisions`, { decision: 'cancel_draft', version: made.version, commandId: randomUUID() })
    expect(cancelled.state).toBe('cancelled')
    await fails(sup, 'POST', `/hr/skills/${made.skillId}/decisions`, { decision: 'reopen', version: cancelled.version, commandId: randomUUID() }, 403)
    const reopened = await ok<SkillReceipt>(hr, 'POST', `/hr/skills/${made.skillId}/decisions`, { decision: 'reopen', version: cancelled.version, reason: 'ยกเลิกผิด', commandId: randomUUID() })
    expect(reopened.state).toBe('draft')
    expect(await ok<SkillDetail>(sup2, 'GET', `/hr/skills/${made.skillId}`)).toMatchObject({ state: 'draft', draftSeq: 1 })
    await fails(hr, 'POST', `/hr/skills/${made.skillId}/decisions`, { decision: 'reopen', version: reopened.version, commandId: randomUUID() }, 409, 'not_cancelled')
    // L5: an HR admin approving their own draft is allowed, and marked.
    const own = await ok<SkillReceipt>(hr, 'POST', '/hr/skills', { ...content('การจัดการสิทธิ์ผู้ใช้'), commandId: randomUUID() }, 201)
    await ok(hr, 'POST', `/hr/skills/${own.skillId}/decisions`, { decision: 'approve', version: own.version, commandId: randomUUID() })
    const detail = await ok<SkillDetail>(viewer, 'GET', `/hr/skills/${own.skillId}`)
    expect(detail.decisions).toEqual([expect.objectContaining({ decision: 'approve', actorRole: 'hr_admin', selfApproved: true })])
    expect((await ok<SkillDetail>(viewer, 'GET', `/hr/skills/${made.skillId}`)).decisions.every((d) => !d.selfApproved)).toBe(true)
    const [row] = await (await testDb()).select().from(hrAudit).where(and(eq(hrAudit.action, 'skill_approve'), eq(hrAudit.objectId, own.skillId)))
    expect(row!.after).toMatchObject({ selfApproved: true })
  })

  it('L6: a catalogue import writes one access history row per item, with before and after', async () => {
    await enrol()
    await importBundle()
    const db = await testDb()
    const rowsOf = async (action: string) => (await db.select().from(hrAudit).where(eq(hrAudit.action, action as never))).filter((r) => r.reason === 'catalogue import')
    expect((await rowsOf('catalogue_create')).map((r) => r.objectKind).sort()).toEqual(['competency', 'competency', 'competency', 'rubric', 'track', 'track'])
    expect(await rowsOf('skill_create')).toHaveLength(2)
    await importBundle({ competencies: [{ ...BUNDLE.competencies[0]!, titleEn: 'Requirements' }], skills: [{ ...BUNDLE.skills[1]!, description: 'ใหม่' }] })
    const [upd] = await rowsOf('catalogue_update')
    expect(upd).toMatchObject({ objectKind: 'competency', before: expect.objectContaining({ code: 'DEMO-C1', titleEn: 'Requirements analysis' }), after: expect.objectContaining({ titleEn: 'Requirements' }) })
    expect((await rowsOf('skill_revise'))[0]).toMatchObject({ before: { seq: 1, title: 'การสื่อสารกับผู้ใช้งาน' }, after: expect.objectContaining({ seq: 2 }) })
  })

  it('L7, L8: AI drafts and duplicate checks are rate-limited per person; the append-only tables refuse TRUNCATE', async () => {
    await enrol()
    await importBundle()
    await openWindow()
    for (let i = 0; i < 10; i++) await fails(sup, 'POST', '/hr/skills/ai-draft', { title: `ทักษะ ${i}` }, 409, 'hr_ai_off')
    const limited = await call(sup, 'POST', '/hr/skills/ai-draft', { title: 'อีกครั้ง' })
    expect(limited.statusCode).toBe(429)
    expect(limited.headers['retry-after']).toBeTruthy()
    // Per person: someone else is not held back.
    await fails(sup2, 'POST', '/hr/skills/ai-draft', { title: 'อีกครั้ง' }, 409, 'hr_ai_off')
    for (let i = 0; i < 30; i++) await ok(sup, 'POST', '/hr/skills/duplicates', { title: `ทักษะ ${i}` })
    expect((await call(sup, 'POST', '/hr/skills/duplicates', { title: 'อีกครั้ง' })).statusCode).toBe(429)
    const db = await testDb()
    for (const t of ['skill_revisions', 'skill_decisions', 'hr_cycle_phases', 'skill_releases', 'cert_policies', 'rubric_versions', 'track_requirements', 'rubric_criteria', 'rubric_thresholds']) {
      await refused(db.execute(sql.raw(`truncate ${t} cascade`)), /append-only/)
    }
    await refused(db.execute(sql`truncate skills cascade`), /append-only/)
  })
})
