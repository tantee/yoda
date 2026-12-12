import type {
  ApplicationKind,
  CertPolicyRules,
  CorrectionInput,
  Dashboard,
  DashboardCell,
  EligibilityRow,
  Publication,
  PublicationInput,
  Publishable,
  ResultOutcome,
  Rollover,
  RolloverInput,
  RolloverOutcome,
  RolloverRow,
} from '@yoda/shared'
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import {
  agendas,
  assessmentApplications,
  assessmentResults,
  careerTracks,
  certificationRevocations,
  certifications,
  examComponents,
  examConfigs,
  examScores,
  hrCycles,
  hrRollovers,
  mandatorySittings,
  orgUnits,
  resultPublications,
  staffProfiles,
} from '../db/schema.js'
import { notify } from '../notifications/service.js'
import { runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { appRow, decide, notAboutMe, ownApplication, phaseOf, staffRow, subjectOf, type AppRow } from './assessment.js'
import { aboutMe, certificationsOf, expiryFor, summaryOf } from './certification.js'
import { auditCommand, hashOf, priorReceipt } from './competency.js'
import { latestExpectations } from './planning.js'
import { policyOf } from './portfolio.js'
import { cut2, examResult, fractionText, hundredths, type ExamComponentRule } from './scorer.js'
import { audit, auditReads, notifyHrAdmins, teamOf, type HrAccess } from './service.js'

/**
 * Publication, corrections, rollover and the reports (proposal §6.4, D14).
 *
 * A publication cites the committee meeting that approved it (an agenda that is not cancelled and has started) and is
 * immutable with its results (triggers). A pass creates the certification (basis `exam`, or `maintained` for a
 * maintain or mandatory sitting) with the publisher as `created_by`, unverified: the four-eyes rules of 1.75.0 apply,
 * so another HR admin verifies it before it counts. A correction is a new publication with a reason; a certification
 * it takes back is revoked (append-only), and a new pass creates a new one.
 *
 * Rollover runs once per cycle, by the cycle's certification policy (data, D10): a pass is certified; a fail steps the
 * level down by one when `failStepDown` (from level 2 up; there is no level 0); someone who did not sit keeps their
 * level and, when `mandatorySitting`, must sit the next cycle.
 */

type CycleRow = typeof hrCycles.$inferSelect
type ResultRow = typeof assessmentResults.$inferSelect

const PASS: readonly ResultOutcome[] = ['passed', 'maintained']

function requireAdmin(a: HrAccess): void {
  if (!a.hrAdmin) throw forbidden()
}

/** When certifications from a cycle take effect: its certification phase's first day, else 1 October of its certification FY. */
export async function effectiveFromOf(db: Db | Tx, cycle: CycleRow): Promise<string> {
  return (await phaseOf(db, cycle, 'certification_effective'))?.opensOn ?? `${cycle.certificationFy - 1}-10-01`
}

/**
 * The approving meeting: an agenda that exists, is not cancelled, and has started (it took place); tied to the cycle
 * (L1): never one another cycle's publications cite, and held no earlier than `notBefore` (the latest submission it
 * approves, or for a correction the meeting of the publication it corrects).
 */
async function meetingOf(tx: Tx, agendaId: string, cycleId: string, notBefore: Date) {
  const [m] = await tx.select().from(agendas).where(eq(agendas.id, agendaId))
  if (!m) throw notFound()
  if (m.state === 'cancelled' || m.meetingAt.getTime() > Date.now()) throw invalidState('meeting_not_held')
  const [other] = await tx.select({ id: resultPublications.id }).from(resultPublications).where(and(eq(resultPublications.agendaId, agendaId), ne(resultPublications.cycleId, cycleId))).limit(1)
  if (other) throw invalidState('meeting_of_another_cycle')
  if (m.meetingAt.getTime() < notBefore.getTime()) throw invalidState('meeting_before_applications')
  return m
}

type Outcome = { outcome: ResultOutcome; levelAwarded: number | null; total: string | null; shown: string | null; detail: Record<string, unknown> }

async function configRules(tx: Db | Tx, configId: string) {
  const [config] = await tx.select().from(examConfigs).where(eq(examConfigs.id, configId))
  if (!config) throw invalidState('no_exam_config')
  const comps = await tx.select().from(examComponents).where(eq(examComponents.configId, configId)).orderBy(asc(examComponents.ordinal))
  return { config, comps: comps.map((c) => ({ id: c.id, name: c.name, maxScore: c.maxScore, weight: c.weight, minPercent: c.minPercent })) }
}

/** The outcome by the rules: exam scores against the configuration and the target level's pass rule (D12). */
function examOutcome(app: Pick<AppRow, 'targetLevel' | 'kind'>, config: { id: string; version: number; passRules: Record<string, { minTotal: number; operator: '>' | '>=' }> }, comps: (ExamComponentRule & { name: string })[], scores: Map<string, string>, absent: boolean): Outcome {
  const rule = config.passRules[String(app.targetLevel)]
  if (!rule) throw invalidState('no_pass_rule')
  const scoreList = comps.map((c) => ({ componentId: c.id, name: c.name, score: scores.get(c.id) ?? null }))
  const base = { configId: config.id, configVersion: config.version, passRule: rule, scores: scoreList, absent }
  if (absent) return { outcome: 'absent', levelAwarded: null, total: null, shown: null, detail: base }
  if (comps.some((c) => !scores.has(c.id))) throw invalidState('scores_missing')
  const r = examResult(comps, scores, rule)
  const pass = r.passes
  const outcome: ResultOutcome = pass ? (app.kind === 'maintain' || app.kind === 'mandatory' ? 'maintained' : 'passed') : 'failed'
  return { outcome, levelAwarded: pass ? app.targetLevel : null, total: fractionText(r.total), shown: cut2(r.total), detail: { ...base, minimumsMet: r.minimumsMet } }
}

/** What an application would publish now (a document fail, or a finalized exam); null when it is not ready. */
async function outcomeNow(tx: Db | Tx, app: AppRow): Promise<Outcome | null> {
  if (app.state === 'document_failed') return { outcome: 'document_failed', levelAwarded: null, total: null, shown: null, detail: { document: false } }
  if (app.state !== 'exam' || !app.examFinalizedAt || !app.examConfigId) return null
  const { config, comps } = await configRules(tx, app.examConfigId)
  const scores = await tx.select().from(examScores).where(and(eq(examScores.applicationId, app.id), eq(examScores.state, 'final')))
  return examOutcome(app, config as never, comps, new Map(scores.map((s) => [s.componentId, s.score])), app.examAbsent)
}

/** Ready to publish in a cycle: finalized exams and failed document reviews (HR admins; a list read, recorded). */
export async function publishable(db: Db, a: HrAccess, cycleId: string): Promise<Publishable[]> {
  requireAdmin(a)
  const rows = await db
    .select({ app: assessmentApplications, staff: staffProfiles, trackCode: careerTracks.code })
    .from(assessmentApplications)
    .innerJoin(staffProfiles, eq(staffProfiles.id, assessmentApplications.staffId))
    .innerJoin(careerTracks, eq(careerTracks.id, assessmentApplications.trackId))
    .where(and(eq(assessmentApplications.cycleId, cycleId), inArray(assessmentApplications.state, ['exam', 'document_failed'])))
    .orderBy(asc(staffProfiles.displayName))
  const out: Publishable[] = []
  const shown: { id: string; personId: string | null; displayName: string }[] = []
  for (const { app, staff, trackCode } of rows) {
    // Nobody prepares the publication of their own result.
    if (staff.personId === a.me.id || app.subjectPersonId === a.me.id) continue
    const o = await outcomeNow(db, app)
    if (!o) continue
    shown.push({ id: staff.id, personId: staff.personId, displayName: staff.displayName })
    out.push({ applicationId: app.id, name: staff.displayName, employeeId: staff.employeeId, trackCode, targetLevel: app.targetLevel, kind: app.kind as ApplicationKind, outcome: o.outcome, levelAwarded: o.levelAwarded, examTotal: o.shown })
  }
  if (shown.length) await auditReads(db, a, 'view_list', shown, 'assessment_result', { cycleId, publishable: true })
  return out
}

/** A certification from a published pass: the publisher records it, another HR admin verifies it (four eyes). */
async function certify(tx: Tx, a: HrAccess, cycle: CycleRow, app: AppRow, staff: typeof staffProfiles.$inferSelect, level: number, basis: 'exam' | 'maintained', publicationId: string, reason: string): Promise<string> {
  const [track] = await tx.select().from(careerTracks).where(eq(careerTracks.id, app.trackId))
  if (level > track!.maxLevel) throw invalidState('above_track_max')
  const rules = await policyOf(tx, cycle)
  const effectiveFrom = await effectiveFromOf(tx, cycle)
  const [row] = await tx
    .insert(certifications)
    .values({
      staffId: staff.id,
      trackId: app.trackId,
      level,
      effectiveFrom,
      expiresOn: expiryFor(effectiveFrom, level, rules),
      basis,
      policyId: cycle.policyId,
      publicationId,
      reason,
      createdBy: a.me.id,
      subjectPersonId: staff.personId,
    })
    .returning()
  await audit(tx, { actorId: a.me.id, action: 'cert_create', objectKind: 'certification', objectId: row!.id, ...subjectOf(staff), reason, after: { track: track!.code, level, effectiveFrom, expiresOn: row!.expiresOn, basis, publicationId } })
  return row!.id
}

async function tellResult(ctx: WorkCtx, staff: typeof staffProfiles.$inferSelect, cycle: CycleRow, resultId: string, correction: boolean): Promise<void> {
  if (!staff.personId) return
  await notify(ctx, {
    personId: staff.personId,
    kind: 'hr_result',
    title: correction ? 'แก้ไขผลการประเมินแล้ว' : 'ประกาศผลการประเมินแล้ว',
    body: cycle.label,
    link: '/staff/portfolio?tab=results',
    dedupeKey: `hr-result:${resultId}:${staff.personId}`,
  })
}

/** Publishes the results of applications, citing the approving meeting (HR admins; never one's own). */
export async function publishResults(deps: WorkDeps, a: HrAccess, input: PublicationInput): Promise<string> {
  requireAdmin(a)
  return runWork(deps, { id: a.me.id, kind: 'person' }, async (ctx) => {
    const tx = ctx.tx
    const inputHash = hashOf({ op: 'publish', ...input, applicationIds: [...input.applicationIds].sort(), commandId: undefined })
    const prior = await priorReceipt<{ id: string }>(tx, a.me, input.commandId, inputHash)
    if (prior) return prior.id
    const [cycle] = await tx.select().from(hrCycles).where(eq(hrCycles.id, input.cycleId))
    if (!cycle) throw notFound()
    const ids = [...new Set(input.applicationIds)].sort()
    const apps: { app: AppRow; staff: typeof staffProfiles.$inferSelect; o: Outcome }[] = []
    for (const id of ids) {
      const app = await appRow(tx, id, true)
      if (app.cycleId !== cycle.id) throw invalidState('wrong_cycle')
      const staff = await staffRow(tx, app.staffId)
      await notAboutMe(tx, a.me, staff, app)
      const o = await outcomeNow(tx, app)
      if (!o) throw new HttpError(409, { error: 'invalid_state', reason: 'not_publishable' })
      apps.push({ app, staff, o })
    }
    const meeting = await meetingOf(tx, input.agendaId, cycle.id, new Date(Math.max(...apps.map((x) => x.app.submittedAt.getTime()))))
    const [pub] = await tx
      .insert(resultPublications)
      .values({ cycleId: cycle.id, agendaId: meeting.id, meetingTitle: meeting.title, meetingAt: meeting.meetingAt, publishedBy: a.me.id, publishedByName: a.profile?.displayName ?? a.me.displayName, reason: input.reason, commandId: input.commandId })
      .returning()
    for (const { app, staff, o } of apps) {
      const certId = o.levelAwarded ? await certify(tx, a, cycle, app, staff, o.levelAwarded, o.outcome === 'maintained' ? 'maintained' : 'exam', pub!.id, `ประกาศผล ${cycle.label}: ${meeting.title}`) : null
      const [r] = await tx
        .insert(assessmentResults)
        .values({ publicationId: pub!.id, applicationId: app.id, staffId: staff.id, trackId: app.trackId, targetLevel: app.targetLevel, kind: app.kind, outcome: o.outcome, levelAwarded: o.levelAwarded, examTotal: o.total, examTotalShown: o.shown, detail: o.detail, certificationId: certId })
        .returning()
      await tx.update(assessmentApplications).set({ state: 'published', version: sql`${assessmentApplications.version} + 1`, updatedAt: sql`now()` }).where(eq(assessmentApplications.id, app.id))
      await decide(tx, app, { stage: 'publication', decision: o.outcome, reason: meeting.title, detail: { publicationId: pub!.id }, actor: { id: a.me.id, name: a.profile?.displayName ?? a.me.displayName, role: 'hr_admin' } })
      await audit(tx, { actorId: a.me.id, action: 'result_publish', objectKind: 'assessment_result', objectId: r!.id, ...subjectOf(staff), reason: input.reason, after: { publicationId: pub!.id, meeting: meeting.title, outcome: o.outcome, levelAwarded: o.levelAwarded } })
      await tellResult(ctx, staff, cycle, r!.id, false)
    }
    await auditCommand(tx, { actorId: a.me.id, action: 'result_publish', objectKind: 'result_publication', objectId: pub!.id, reason: input.reason, after: { count: apps.length, meeting: meeting.title }, commandId: input.commandId }, inputHash, { id: pub!.id })
    return pub!.id
  })
}

async function latestResult(tx: Db | Tx, applicationId: string): Promise<ResultRow | null> {
  const [r] = await tx.select().from(assessmentResults).where(eq(assessmentResults.applicationId, applicationId)).orderBy(desc(assessmentResults.createdAt)).limit(1)
  return r ?? null
}

/**
 * Corrects a published result: a new publication citing the meeting that approved the correction and the one it
 * corrects, with a reason. The outcome is recomputed by the rules from the corrected scores or document outcome; a
 * certification that no longer holds is revoked, a new pass is certified (unverified, four eyes).
 */
export async function correctResult(deps: WorkDeps, a: HrAccess, input: CorrectionInput): Promise<string> {
  requireAdmin(a)
  return runWork(deps, { id: a.me.id, kind: 'person' }, async (ctx) => {
    const tx = ctx.tx
    const inputHash = hashOf({ op: 'correct', ...input, commandId: undefined })
    const prior = await priorReceipt<{ id: string }>(tx, a.me, input.commandId, inputHash)
    if (prior) return prior.id
    const app = await appRow(tx, input.applicationId, true)
    const staff = await staffRow(tx, app.staffId)
    await notAboutMe(tx, a.me, staff, app)
    const prev = await latestResult(tx, app.id)
    if (app.state !== 'published' || !prev) throw invalidState('not_published')
    const [prevPub] = await tx.select().from(resultPublications).where(eq(resultPublications.id, prev.publicationId))
    const meeting = await meetingOf(tx, input.agendaId, app.cycleId, prevPub!.meetingAt)
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`hr:result:${app.id}`}))`)
    const [cycle] = await tx.select().from(hrCycles).where(eq(hrCycles.id, app.cycleId))
    const docPassed = input.documentPassed ?? prev.outcome !== 'document_failed'
    let o: Outcome
    if (!docPassed) o = { outcome: 'document_failed', levelAwarded: null, total: null, shown: null, detail: { document: false } }
    else {
      const configId = (prev.detail.configId as string | undefined) ?? app.examConfigId
      if (!configId) throw invalidState('no_exam_config')
      const { config, comps } = await configRules(tx, configId)
      const before = new Map(((prev.detail.scores as { componentId: string; score: string | null }[] | undefined) ?? []).filter((s) => s.score !== null).map((s) => [s.componentId, s.score!]))
      const scores = input.scores ? new Map(input.scores.map((s) => [s.componentId, s.score.toFixed(2)])) : before
      for (const [id, s] of scores) {
        const c = comps.find((x) => x.id === id)
        if (!c) throw invalidState('unknown_component')
        if (hundredths(s) > hundredths(c.maxScore)) throw invalidState('above_max_score')
      }
      o = examOutcome(app, config as never, comps, scores, input.absent ?? prev.outcome === 'absent')
    }
    if (o.outcome === prev.outcome && o.levelAwarded === prev.levelAwarded && o.total === prev.examTotal) throw invalidState('no_change')
    const [pub] = await tx
      .insert(resultPublications)
      .values({ cycleId: app.cycleId, agendaId: meeting.id, meetingTitle: meeting.title, meetingAt: meeting.meetingAt, publishedBy: a.me.id, publishedByName: a.profile?.displayName ?? a.me.displayName, reason: input.reason, correctsId: prev.publicationId, commandId: input.commandId })
      .returning()
    let certId = prev.certificationId
    if (certId && o.levelAwarded !== prev.levelAwarded) {
      await tx.insert(certificationRevocations).values({ certificationId: certId, publicationId: pub!.id, reason: input.reason, revokedBy: a.me.id })
      await audit(tx, { actorId: a.me.id, action: 'result_correct', objectKind: 'certification', objectId: certId, ...subjectOf(staff), reason: input.reason, after: { revoked: true, publicationId: pub!.id } })
      certId = null
    }
    if (o.levelAwarded && !certId) certId = await certify(tx, a, cycle!, app, staff, o.levelAwarded, o.outcome === 'maintained' ? 'maintained' : 'exam', pub!.id, `แก้ไขผล ${cycle!.label}: ${input.reason}`)
    const [r] = await tx
      .insert(assessmentResults)
      .values({ publicationId: pub!.id, applicationId: app.id, staffId: staff.id, trackId: app.trackId, targetLevel: app.targetLevel, kind: app.kind, outcome: o.outcome, levelAwarded: o.levelAwarded, examTotal: o.total, examTotalShown: o.shown, detail: o.detail, certificationId: certId, supersedesId: prev.id })
      .returning()
    await decide(tx, app, { stage: 'publication', decision: `corrected:${o.outcome}`, reason: input.reason, detail: { publicationId: pub!.id, corrects: prev.publicationId }, actor: { id: a.me.id, name: a.profile?.displayName ?? a.me.displayName, role: 'hr_admin' } })
    await auditCommand(
      tx,
      { actorId: a.me.id, action: 'result_correct', objectKind: 'assessment_result', objectId: r!.id, ...subjectOf(staff), reason: input.reason, before: { outcome: prev.outcome, levelAwarded: prev.levelAwarded, examTotal: prev.examTotalShown }, after: { outcome: o.outcome, levelAwarded: o.levelAwarded, examTotal: o.shown, publicationId: pub!.id }, commandId: input.commandId },
      inputHash,
      { id: pub!.id },
    )
    await tellResult(ctx, staff, cycle!, r!.id, true)
    // A correction that changes the outcome or the level is told to every other HR admin (L1): four eyes after the fact.
    if (o.outcome !== prev.outcome || o.levelAwarded !== prev.levelAwarded) {
      await notifyHrAdmins(ctx, {
        title: `แก้ไขผลการประเมินของ ${staff.displayName}`,
        body: `${cycle!.label}: ${prev.outcome}${prev.levelAwarded ? ` ระดับ ${prev.levelAwarded}` : ''} → ${o.outcome}${o.levelAwarded ? ` ระดับ ${o.levelAwarded}` : ''} โดย ${a.profile?.displayName ?? a.me.displayName} อ้างการประชุม ${meeting.title}: ${input.reason}`,
        link: '/staff/results',
        dedupeKey: `hr-correction:${r!.id}`,
        except: a.me.id,
      })
    }
    return pub!.id
  })
}

/** The publications of a cycle with their results (HR readers; recorded). */
export async function listPublications(db: Db, a: HrAccess, cycleId: string): Promise<Publication[]> {
  if (!a.hrReader) throw forbidden()
  const pubs = await db.select().from(resultPublications).where(eq(resultPublications.cycleId, cycleId)).orderBy(asc(resultPublications.createdAt))
  if (!pubs.length) return []
  const rows = await db
    .select({ r: assessmentResults, staff: staffProfiles, trackCode: careerTracks.code })
    .from(assessmentResults)
    .innerJoin(staffProfiles, eq(staffProfiles.id, assessmentResults.staffId))
    .innerJoin(careerTracks, eq(careerTracks.id, assessmentResults.trackId))
    .where(inArray(assessmentResults.publicationId, pubs.map((p) => p.id)))
    .orderBy(asc(staffProfiles.displayName))
  await auditReads(db, a, 'view_list', [...new Map(rows.map((x) => [x.staff.id, { id: x.staff.id, personId: x.staff.personId, displayName: x.staff.displayName }])).values()], 'assessment_result', { cycleId })
  return pubs.map((p) => ({
    id: p.id,
    cycleId: p.cycleId,
    agendaId: p.agendaId,
    meetingTitle: p.meetingTitle,
    meetingAt: p.meetingAt.toISOString(),
    publishedBy: p.publishedByName,
    publishedAt: p.createdAt.toISOString(),
    reason: p.reason,
    correctsId: p.correctsId,
    results: rows
      .filter((x) => x.r.publicationId === p.id)
      .map(({ r, staff, trackCode }) => ({
        id: r.id,
        publicationId: p.id,
        applicationId: r.applicationId,
        outcome: r.outcome as ResultOutcome,
        levelAwarded: r.levelAwarded,
        examTotal: r.examTotalShown,
        meetingTitle: p.meetingTitle,
        meetingAt: p.meetingAt.toISOString(),
        publishedAt: p.createdAt.toISOString(),
        correction: !!p.correctsId,
        reason: p.reason,
        name: staff.displayName,
        employeeId: staff.employeeId,
        trackCode,
      })),
  }))
}

// ---- rollover ----

type Plan = RolloverRow & { trackId: string | null; personId: string | null; subjectPersonId: string | null }

/** What the rollover would do (pure over the facts): one row per person with a result or a counted certification. */
export function rolloverOutcome(
  rules: Pick<CertPolicyRules, 'failStepDown' | 'mandatorySitting'> | null,
  f: { result: { outcome: ResultOutcome; levelAwarded: number | null } | null; heldInTrack: number | null; heldAny: number | null },
): { outcome: RolloverOutcome; fromLevel: number | null; toLevel: number | null; mandatory: boolean } | null {
  if (f.result && PASS.includes(f.result.outcome)) return { outcome: 'certified', fromLevel: f.heldInTrack, toLevel: f.result.levelAwarded, mandatory: false }
  if (f.result) {
    const held = f.heldInTrack
    if (rules?.failStepDown && held !== null && held >= 2) return { outcome: 'stepped_down', fromLevel: held, toLevel: held - 1, mandatory: false }
    return { outcome: 'failed_kept', fromLevel: held, toLevel: held, mandatory: false }
  }
  if (f.heldAny !== null) return { outcome: 'carried_forward', fromLevel: f.heldAny, toLevel: f.heldAny, mandatory: !!rules?.mandatorySitting }
  return null
}

async function rolloverPlan(db: Db | Tx, from: CycleRow): Promise<{ rows: Plan[]; pending: number }> {
  const apps = await db.select().from(assessmentApplications).where(and(eq(assessmentApplications.cycleId, from.id), ne(assessmentApplications.state, 'withdrawn')))
  const pending = apps.filter((x) => x.state !== 'published').length
  const staff = await db.select().from(staffProfiles).where(eq(staffProfiles.employment, 'active')).orderBy(asc(staffProfiles.displayName))
  const [rules, certs, tracks] = await Promise.all([policyOf(db, from), certificationsOf(db, staff.map((s) => s.id)), db.select().from(careerTracks)])
  const code = new Map(tracks.map((t) => [t.id, t.code]))
  const rows: Plan[] = []
  for (const s of staff) {
    const app = apps.find((x) => x.staffId === s.id && x.state === 'published')
    const result = app ? await latestResult(db, app.id) : null
    const mine = certs.get(s.id) ?? []
    // The level before this cycle's result: certifications from this cycle's own publications left out.
    const before = mine.filter((c) => !result?.certificationId || c.id !== result.certificationId)
    const inTrack = app ? summaryOf(before, app.trackId) : null
    const any = summaryOf(before, null)
    const o = rolloverOutcome(rules, { result: result ? { outcome: result.outcome as ResultOutcome, levelAwarded: result.levelAwarded } : null, heldInTrack: inTrack?.level ?? null, heldAny: any.level })
    if (!o) continue
    const trackId = app?.trackId ?? any.trackId
    rows.push({ staffId: s.id, name: s.displayName, employeeId: s.employeeId, trackCode: trackId ? (code.get(trackId) ?? null) : null, ...o, trackId, personId: s.personId, subjectPersonId: app?.subjectPersonId ?? null })
  }
  return { rows, pending }
}

const rowOut = ({ trackId: _t, personId: _p, subjectPersonId: _s, ...r }: Plan): RolloverRow => r

/** The rollover of a cycle: done (as it was recorded) or a preview of what it would do now (HR admins; recorded). */
export async function rolloverOf(db: Db, a: HrAccess, fromCycleId: string): Promise<Rollover & { pending: number }> {
  requireAdmin(a)
  const [from] = await db.select().from(hrCycles).where(eq(hrCycles.id, fromCycleId))
  if (!from) throw notFound()
  const [done] = await db.select().from(hrRollovers).where(eq(hrRollovers.fromCycleId, from.id))
  if (done) return { id: done.id, fromCycleId: from.id, toCycleId: done.toCycleId, runAt: done.createdAt.toISOString(), runBy: done.runByName, reason: done.reason, effectiveFrom: done.effectiveFrom, rows: done.rows as RolloverRow[], pending: 0 }
  const { rows, pending } = await rolloverPlan(db, from)
  if (rows.length) await auditReads(db, a, 'view_list', rows.map((r) => ({ id: r.staffId, personId: r.personId, displayName: r.name })), 'rollover', { fromCycleId })
  return { id: null, fromCycleId: from.id, toCycleId: null, runAt: null, runBy: null, reason: '', effectiveFrom: await effectiveFromOf(db, from), rows: rows.map(rowOut), pending }
}

/**
 * Runs the rollover once: step-down certifications (unverified: four eyes), mandatory sittings in the next cycle, and
 * the record of every row. Refused while any application of the cycle is unpublished, and when the runner is among
 * the people it changes.
 */
export async function runRollover(deps: WorkDeps, a: HrAccess, fromCycleId: string, input: RolloverInput): Promise<string> {
  requireAdmin(a)
  return runWork(deps, { id: a.me.id, kind: 'person' }, async (ctx) => {
    const tx = ctx.tx
    const inputHash = hashOf({ op: 'rollover', fromCycleId, ...input, commandId: undefined })
    const prior = await priorReceipt<{ id: string }>(tx, a.me, input.commandId, inputHash)
    if (prior) return prior.id
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`hr:rollover:${fromCycleId}`}))`)
    const [from] = await tx.select().from(hrCycles).where(eq(hrCycles.id, fromCycleId))
    const [to] = await tx.select().from(hrCycles).where(eq(hrCycles.id, input.toCycleId))
    if (!from || !to) throw notFound()
    if (to.id === from.id || to.assessmentFy <= from.assessmentFy) throw invalidState('not_a_later_cycle')
    const [done] = await tx.select({ id: hrRollovers.id }).from(hrRollovers).where(eq(hrRollovers.fromCycleId, from.id))
    if (done) throw invalidState('already_rolled_over')
    const { rows, pending } = await rolloverPlan(tx, from)
    if (pending) throw invalidState('unpublished_applications')
    for (const r of rows) {
      if ((r.outcome === 'stepped_down' || r.mandatory) && (r.personId === a.me.id || r.subjectPersonId === a.me.id || (await aboutMe(tx, a.me, { id: r.staffId, personId: r.personId })))) throw ownApplication()
    }
    const effectiveFrom = await effectiveFromOf(tx, from)
    const [roll] = await tx
      .insert(hrRollovers)
      .values({ fromCycleId: from.id, toCycleId: to.id, effectiveFrom, rows: rows.map(rowOut), reason: input.reason, runBy: a.me.id, runByName: a.profile?.displayName ?? a.me.displayName, commandId: input.commandId })
      .returning()
    const rules = await policyOf(tx, from)
    for (const r of rows) {
      if (r.outcome === 'stepped_down' && r.trackId && r.toLevel) {
        const staff = await staffRow(tx, r.staffId)
        const [c] = await tx
          .insert(certifications)
          .values({ staffId: r.staffId, trackId: r.trackId, level: r.toLevel, effectiveFrom, expiresOn: expiryFor(effectiveFrom, r.toLevel, rules), basis: 'step_down', policyId: from.policyId, rolloverId: roll!.id, reason: `ปรับลดระดับตามนโยบาย ${from.label}: ${input.reason}`, createdBy: a.me.id, subjectPersonId: staff.personId })
          .returning()
        await audit(tx, { actorId: a.me.id, action: 'cert_create', objectKind: 'certification', objectId: c!.id, ...subjectOf(staff), reason: input.reason, after: { basis: 'step_down', level: r.toLevel, from: r.fromLevel, rolloverId: roll!.id } })
      }
      if (r.mandatory) await tx.insert(mandatorySittings).values({ cycleId: to.id, staffId: r.staffId, trackId: r.trackId, level: r.toLevel, rolloverId: roll!.id }).onConflictDoNothing()
    }
    await auditCommand(tx, { actorId: a.me.id, action: 'rollover', objectKind: 'hr_rollover', objectId: roll!.id, reason: input.reason, after: { from: from.label, to: to.label, rows: rows.length, steppedDown: rows.filter((r) => r.outcome === 'stepped_down').length, mandatory: rows.filter((r) => r.mandatory).length }, commandId: input.commandId }, inputHash, { id: roll!.id })
    return roll!.id
  })
}

// ---- reports ----

/**
 * The compensation eligibility list (D14): who passed or maintained a level in the cycle's current results, with the
 * level and why. Never an amount: what a level pays is decided outside Yoda. HR readers only; recorded as an export.
 */
export async function eligibilityList(db: Db, a: HrAccess, cycleId: string): Promise<EligibilityRow[]> {
  if (!a.hrReader) throw forbidden()
  const rows = await db
    .select({ r: assessmentResults, staff: staffProfiles, trackCode: careerTracks.code, unit: orgUnits.nameTh, publishedAt: resultPublications.createdAt, verified: certifications.verified })
    .from(assessmentResults)
    .innerJoin(resultPublications, eq(resultPublications.id, assessmentResults.publicationId))
    .leftJoin(certifications, eq(certifications.id, assessmentResults.certificationId))
    .innerJoin(staffProfiles, eq(staffProfiles.id, assessmentResults.staffId))
    .innerJoin(careerTracks, eq(careerTracks.id, assessmentResults.trackId))
    .leftJoin(orgUnits, eq(orgUnits.id, staffProfiles.orgUnitId))
    .where(eq(resultPublications.cycleId, cycleId))
    .orderBy(asc(assessmentResults.createdAt))
  // The latest result of each application counts.
  const latest = new Map<string, (typeof rows)[number]>()
  for (const x of rows) latest.set(x.r.applicationId, x)
  const out = [...latest.values()]
    .filter((x) => PASS.includes(x.r.outcome as ResultOutcome) && x.r.levelAwarded)
    .sort((x, y) => x.staff.displayName.localeCompare(y.staff.displayName))
  await auditReads(db, a, 'export', out.map((x) => ({ id: x.staff.id, personId: x.staff.personId, displayName: x.staff.displayName })), 'eligibility', { cycleId })
  return out.map((x) => ({
    staffId: x.staff.id,
    name: x.staff.displayName,
    employeeId: x.staff.employeeId,
    unit: x.unit,
    trackCode: x.trackCode,
    level: x.r.levelAwarded!,
    reason: x.r.outcome as 'passed' | 'maintained',
    publishedAt: x.publishedAt.toISOString(),
    verification: x.verified ? ('verified' as const) : ('pending' as const),
  }))
}

export const SMALL_CELL = 5

/**
 * The skill dashboard: per track and expected level (the approved plans' expectations), how many people, how many
 * hold the expected level or above, and their certification statuses. HR readers see everyone, committee members the
 * people expected in their track groups, a supervisor their team today. Counts below five are hidden (null) from
 * everyone but HR admins, so a small cell never names a person.
 */
export async function skillDashboard(db: Db, a: HrAccess, cycleId: string): Promise<Dashboard> {
  let scope: Dashboard['scope']
  let staffIds: string[]
  if (a.hrReader) {
    scope = 'all'
    staffIds = (await db.select({ id: staffProfiles.id }).from(staffProfiles).where(eq(staffProfiles.employment, 'active'))).map((r) => r.id)
  } else if (a.committeeGroups.size) {
    scope = 'committee'
    staffIds = (await db.select({ id: staffProfiles.id }).from(staffProfiles).where(eq(staffProfiles.employment, 'active'))).map((r) => r.id)
  } else if (a.profile && (await teamOf(db, a.profile.id)).length) {
    scope = 'team'
    staffIds = (await teamOf(db, a.profile.id)).map((t) => t.staffId)
  } else throw forbidden()
  const [exp, tracks] = await Promise.all([latestExpectations(db, cycleId, staffIds), db.select().from(careerTracks)])
  const trackOf = new Map(tracks.map((t) => [t.id, t]))
  const expected = [...exp.values()].filter((e) => scope !== 'committee' || a.committeeGroups.has(trackOf.get(e.trackId)?.groupCode ?? ''))
  const certs = await certificationsOf(db, expected.map((e) => e.staffId))
  const cells = new Map<string, { trackId: string; level: number; people: number; at: number; statuses: Record<string, number> }>()
  for (const e of expected) {
    const key = `${e.trackId}:${e.expectedLevel}`
    const cell = cells.get(key) ?? { trackId: e.trackId, level: e.expectedLevel, people: 0, at: 0, statuses: {} }
    const s = summaryOf(certs.get(e.staffId) ?? [], e.trackId)
    cell.people++
    if (s.level !== null && s.level >= e.expectedLevel) cell.at++
    cell.statuses[s.status] = (cell.statuses[s.status] ?? 0) + 1
    cells.set(key, cell)
  }
  const out: DashboardCell[] = [...cells.values()]
    .map((c) => {
      const t = trackOf.get(c.trackId)!
      const hidden = !a.hrAdmin && c.people < SMALL_CELL
      return {
        trackCode: t.code,
        trackName: t.nameTh,
        expectedLevel: c.level,
        people: hidden ? null : c.people,
        atExpected: hidden ? null : c.at,
        statuses: Object.fromEntries(Object.entries(c.statuses).map(([k, v]) => [k, hidden ? null : v])),
        hidden,
      }
    })
    .sort((x, y) => x.trackCode.localeCompare(y.trackCode) || x.expectedLevel - y.expectedLevel)
  return { cycleId, scope, cells: out }
}
