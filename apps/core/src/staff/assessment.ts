import type {
  ApplicationDetail,
  ApplicationEvidence,
  ApplicationKind,
  ApplicationState,
  ShownApplicationState,
  ApplicationSubmit,
  ApplicationSummary,
  AssessmentActorRole,
  AssessmentDecision,
  CommitteeDecide,
  DecisionStage,
  DocumentScore,
  ManualScoreInput,
  Me,
  MyAssessment,
  PublishedResult,
  SupervisorDecide,
} from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNull, ne, notInArray, sql } from 'drizzle-orm'
import type { AppDeps } from '../app.js'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import {
  assessmentApplications,
  assessmentDecisions,
  assessmentResults,
  careerTracks,
  evidenceAnalyses,
  evidenceFiles,
  evidenceItems,
  evidenceLinks,
  examGroups,
  examSessions,
  hrCyclePhases,
  hrCycles,
  mandatorySittings,
  portfolios,
  resultPublications,
  staffProfiles,
} from '../db/schema.js'
import { notify } from '../notifications/service.js'
import { addDays } from '../timesheet/service.js'
import { runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { aboutMe, certificationsOf, summaryOf } from './certification.js'
import { auditCommand, hashOf, priorReceipt } from './competency.js'
import { isStale } from './coverage.js'
import { unreadablePages } from './evidence-extract.js'
import { cycleRow } from './planning.js'
import { publishedConfig } from './exams.js'
import { cutoffOf, policyOf, rubricRules } from './portfolio.js'
import { scoreDocument } from './scorer.js'
import { audit, auditReads, supervisorOn, teamOf, today, type HrAccess } from './service.js'

/**
 * บุคลากรและสมรรถนะ, phase 5 (proposal §6.4, §7.1, §11 row 5): the annual assessment.
 *
 * Submission freezes the portfolio into a snapshot (the rules, every evidence version with its hash and links) that
 * the reviewers read; the person submits until the cut-off, and a daily job submits what is still open after it.
 * The supervisor (today's) approves or returns; the committee of the track's group scores the manual-review criteria
 * with reasons and decides the document review, the deterministic scorer (scorer.ts) beside it. Exams (exams.ts),
 * publication and rollover (results.ts) follow.
 *
 * Who may do what (§7.1), decided here: the person and their supervisor read the application (no scores before
 * publication); committee members read and act on applications of their track groups only, HR readers read all;
 * every committee and HR read of someone else's application is audited. Nobody reviews, scores or publishes an
 * application about themselves, whatever grants they hold (dual roles: `aboutMe`, now or ever).
 */

export type AppRow = typeof assessmentApplications.$inferSelect
type CycleRow = typeof hrCycles.$inferSelect
type ProfileRow = typeof staffProfiles.$inferSelect
type PortfolioRow = typeof portfolios.$inferSelect

const LIVE_CYCLE = ['published', 'active']
/** How long a returned application stays open to changes when the timeline has no supervisor review phase. */
export const RETURN_DAYS = 14

// ---- the timeline ----

export async function phaseOf(db: Db | Tx, cycle: CycleRow, phase: string): Promise<{ opensOn: string; closesOn: string } | null> {
  const [p] = await db
    .select({ opensOn: hrCyclePhases.opensOn, closesOn: hrCyclePhases.closesOn })
    .from(hrCyclePhases)
    .where(and(eq(hrCyclePhases.cycleId, cycle.id), eq(hrCyclePhases.revision, cycle.timelineRevision), sql`${hrCyclePhases.phase} = ${phase}`))
  return p ?? null
}

/** The last day to submit: the submission phase's end, else the portfolio cut-off; null when the timeline has neither. */
export async function submitByOf(db: Db | Tx, cycle: CycleRow): Promise<string | null> {
  return (await phaseOf(db, cycle, 'submission'))?.closesOn ?? (await cutoffOf(db, cycle)).closesOn
}

async function submissionOpen(db: Db | Tx, cycle: CycleRow): Promise<boolean> {
  if (!LIVE_CYCLE.includes(cycle.state)) return false
  const by = await submitByOf(db, cycle)
  return !by || today() <= by
}

// ---- the snapshot ----

export type SnapshotEvidence = ApplicationEvidence & { fileId: string | null; unreadable: number }
export type Snapshot = {
  rubricVersionId: string | null
  cutoff: string | null
  reqs: { competencyId: string; code: string; title: string; requiredLevel: number }[]
  criteria: { id: string; competencyId: string; variant: string; level: number; code: string; title: string; manualReview: boolean; rule: Record<string, unknown> }[]
  thresholds: { competencyId: string; variant: string; level: number; minPercent: string; operator: '>' | '>=' }[]
  evidence: SnapshotEvidence[]
}

/** The portfolio as it is now, frozen: the rules it is measured by and every evidence version with its hash and links. */
export async function snapshotOf(db: Db | Tx, cycle: CycleRow, p: PortfolioRow): Promise<{ snapshot: Snapshot; hash: string }> {
  const [cutoff, policy, rules, items] = await Promise.all([
    cutoffOf(db, cycle),
    policyOf(db, cycle),
    rubricRules(db, cycle, p.trackId, p.targetLevel),
    db.select().from(evidenceItems).where(and(eq(evidenceItems.portfolioId, p.id), isNull(evidenceItems.removedAt))).orderBy(asc(evidenceItems.workDate), asc(evidenceItems.id)),
  ])
  const ids = items.map((i) => i.id)
  const fileIds = items.map((i) => i.fileId).filter((x): x is string => !!x)
  const [links, analyses, files] = await Promise.all([
    ids.length ? db.select({ evidenceId: evidenceLinks.evidenceId, criterionId: evidenceLinks.criterionId }).from(evidenceLinks).where(inArray(evidenceLinks.evidenceId, ids)) : [],
    ids.length ? db.select().from(evidenceAnalyses).where(inArray(evidenceAnalyses.evidenceId, ids)).orderBy(asc(evidenceAnalyses.createdAt)) : [],
    fileIds.length ? db.select({ id: evidenceFiles.id, pageTexts: evidenceFiles.pageTexts }).from(evidenceFiles).where(inArray(evidenceFiles.id, fileIds)) : [],
  ])
  const now = today()
  const evidence: SnapshotEvidence[] = items.map((i) => {
    const reading = analyses.filter((r) => r.evidenceId === i.id && r.contentHash === i.contentHash).at(-1)
    const f = files.find((x) => x.id === i.fileId)
    const unreadable = f?.pageTexts ? unreadablePages(f.pageTexts).length : 0
    return {
      id: i.id,
      version: i.version,
      title: i.title,
      workDate: i.workDate,
      contentHash: i.contentHash,
      source: (i.fileId ? 'file' : i.yodaKind) as ApplicationEvidence['source'],
      fileId: i.fileId,
      stale: isStale(i, { today: now, cutoff: cutoff.closesOn, maxAgeMonths: policy?.evidenceMaxAgeMonths }),
      flagged: !!reading && (reading.flags.personalData || reading.flags.injectionSuspected || reading.unreadablePages.length > 0),
      unreadable,
      criterionIds: [...new Set(links.filter((l) => l.evidenceId === i.id && l.criterionId).map((l) => l.criterionId!))].sort(),
    }
  })
  const snapshot: Snapshot = {
    rubricVersionId: cycle.rubricVersionId,
    cutoff: cutoff.closesOn,
    reqs: rules.reqs,
    criteria: rules.criteria,
    thresholds: rules.thresholds.map((t) => ({ ...t, minPercent: t.minPercent.toFixed(2) })),
    evidence,
  }
  return { snapshot, hash: hashOf(snapshot) }
}

/** The scorer over a snapshot and the committee's manual scores (the latest per criterion). */
export function scoreOf(snap: Snapshot, decisions: readonly { stage: string; detail: Record<string, unknown> | null }[]): DocumentScore {
  const manual = new Map<string, number>()
  for (const d of decisions) if (d.stage === 'manual_score' && d.detail) manual.set(String(d.detail.criterionId), Number(d.detail.points))
  const counted = new Set(snap.evidence.filter((e) => !e.stale).map((e) => e.id))
  return scoreDocument({
    reqs: snap.reqs,
    criteria: snap.criteria,
    thresholds: snap.thresholds,
    links: snap.evidence.flatMap((e) => e.criterionIds.map((criterionId) => ({ evidenceId: e.id, criterionId, skillId: null }))),
    counted,
    manual,
  })
}

const flaggedCount = (snap: Snapshot) => snap.evidence.filter((e) => e.flagged || e.unreadable > 0 || e.stale).length

// ---- the kind ----

/**
 * What the application asks for: a mandatory sitting when the rollover named the person; else maintain (the level
 * already held in the track, or lower), upgrade (higher), or a track change (no counted level in this track while
 * holding one in another).
 */
export async function kindOf(db: Db | Tx, cycleId: string, staffId: string, trackId: string, targetLevel: number): Promise<ApplicationKind> {
  const [m] = await db.select({ id: mandatorySittings.id }).from(mandatorySittings).where(and(eq(mandatorySittings.cycleId, cycleId), eq(mandatorySittings.staffId, staffId)))
  if (m) return 'mandatory'
  const certs = (await certificationsOf(db, [staffId])).get(staffId) ?? []
  const here = summaryOf(certs, trackId)
  if (here.level !== null) return targetLevel > here.level ? 'upgrade' : 'maintain'
  const anywhere = certs.some((c) => c.trackId !== trackId && summaryOf(certs, c.trackId).level !== null)
  return anywhere ? 'track_change' : 'upgrade'
}

// ---- access ----

export type AppRole = 'own' | 'lead' | 'committee' | 'hr'

/** States the committee never sees (§7.1: it reads after the supervisor's approval). */
const BEFORE_COMMITTEE: readonly string[] = ['submitted', 'returned', 'withdrawn']
/** The committee's steps, shown to the person and their supervisor as `in_review` until a result is published. */
const COMMITTEE_STEPS: readonly string[] = ['supervisor_approved', 'document_passed', 'document_failed']

/**
 * The state as the caller may see it (M2): the person and their supervisor learn the document decision only from the
 * publication, and the exam only once a session is set.
 */
export function shownState(app: Pick<AppRow, 'state' | 'examSessionId'>, neutral: boolean): ShownApplicationState {
  if (!neutral) return app.state as ApplicationState
  if (COMMITTEE_STEPS.includes(app.state)) return 'in_review'
  if (app.state === 'exam' && !app.examSessionId) return 'in_review'
  return app.state as ApplicationState
}

async function groupOf(db: Db | Tx, trackId: string): Promise<string> {
  const [t] = await db.select({ g: careerTracks.groupCode }).from(careerTracks).where(eq(careerTracks.id, trackId))
  return t?.g ?? ''
}

/** Every role the caller holds on an application (a person may hold several: §7.1 dual roles); none is 404. */
export async function rolesOn(db: Db | Tx, a: HrAccess, app: AppRow): Promise<Set<AppRole>> {
  const roles = new Set<AppRole>()
  if (a.profile?.id === app.staffId) roles.add('own')
  if (a.profile && (await supervisorOn(db, app.staffId, today())) === a.profile.id) roles.add('lead')
  // The committee reads an application only after the supervisor approved it (§7.1): never while it is submitted,
  // returned or withdrawn.
  if (a.committeeGroups.size && !BEFORE_COMMITTEE.includes(app.state) && a.committeeGroups.has(await groupOf(db, app.trackId))) roles.add('committee')
  if (a.hrReader) roles.add('hr')
  if (!roles.size) throw notFound()
  return roles
}

export async function appRow(db: Db | Tx, id: string, lock = false): Promise<AppRow> {
  const q = db.select().from(assessmentApplications).where(eq(assessmentApplications.id, id))
  const [row] = lock ? await q.for('update') : await q
  if (!row) throw notFound()
  return row
}

export async function staffRow(db: Db | Tx, id: string): Promise<ProfileRow> {
  const [s] = await db.select().from(staffProfiles).where(eq(staffProfiles.id, id))
  if (!s) throw notFound()
  return s
}

/** Never one's own application, at any stage (dual-role separation): 403 own_application. */
export const ownApplication = () => new HttpError(403, { error: 'own_application' })

export async function notAboutMe(tx: Db | Tx, me: Me, staff: ProfileRow, app?: { subjectPersonId: string | null }): Promise<void> {
  if (await aboutMe(tx, me, staff, app ? { subjectPersonId: app.subjectPersonId } : undefined)) throw ownApplication()
}

export const subjectOf = (s: ProfileRow) => ({ subjectStaffId: s.id, subjectPersonId: s.personId, subjectName: s.displayName })

export async function decide(
  tx: Tx,
  app: AppRow,
  row: { stage: DecisionStage; decision: string; reason?: string; detail?: Record<string, unknown> | null; actor: { id: string | null; name: string | null; role: AssessmentActorRole }; commandId?: string | null },
): Promise<void> {
  await tx.insert(assessmentDecisions).values({
    applicationId: app.id,
    stage: row.stage,
    decision: row.decision,
    reason: row.reason ?? '',
    detail: row.detail ?? null,
    actorId: row.actor.id,
    actorName: row.actor.name,
    actorRole: row.actor.role,
    commandId: row.commandId ?? null,
  })
}

const nameOf = (a: HrAccess) => a.profile?.displayName ?? a.me.displayName

async function notifyPerson(ctx: WorkCtx, staff: ProfileRow, n: { kind: 'hr_review' | 'hr_result'; title: string; body: string; link: string; dedupeKey: string }): Promise<void> {
  if (!staff.personId) return
  await notify(ctx, { personId: staff.personId, kind: n.kind, title: n.title, body: n.body, link: n.link, dedupeKey: `${n.dedupeKey}:${staff.personId}` })
}

// ---- submitting ----

/**
 * Submits a portfolio (the person, until the cut-off or a return's reopened window; an HR admin on their behalf with a
 * reason, never their own). The portfolio becomes `submitted`; a returned application is submitted again in place.
 */
export async function submitApplication(deps: WorkDeps, a: HrAccess, body: ApplicationSubmit): Promise<string> {
  return runWork(deps, { id: a.me.id, kind: 'person' }, async (ctx) => {
    const tx = ctx.tx
    const inputHash = hashOf({ op: 'submit', ...body, commandId: undefined })
    const prior = await priorReceipt<{ id: string }>(tx, a.me, body.commandId, inputHash)
    if (prior) return prior.id
    const [p] = await tx.select().from(portfolios).where(eq(portfolios.id, body.portfolioId)).for('update')
    if (!p) throw notFound()
    const staff = await staffRow(tx, p.staffId)
    const own = a.profile?.id === p.staffId
    if (!own) {
      if (!a.hrAdmin) throw notFound()
      await notAboutMe(tx, a.me, staff)
      if (!body.reason.trim()) throw invalidState('reason_required')
    }
    const cycle = await cycleRow(tx, p.cycleId)
    const id = await submitOne(ctx, cycle, p, staff, { id: a.me.id, name: nameOf(a), role: own ? 'self' : 'hr_admin' }, body.reason, false)
    await auditCommand(
      tx,
      { actorId: a.me.id, action: 'application_submit', objectKind: 'assessment_application', objectId: id, ...subjectOf(staff), reason: body.reason, after: { portfolioId: p.id, onBehalf: !own }, commandId: body.commandId },
      inputHash,
      { id },
    )
    return id
  })
}

/** The submission itself (the person, an HR admin, or the job at the cut-off). Locks the person and cycle. */
async function submitOne(ctx: WorkCtx, cycle: CycleRow, p: PortfolioRow, staff: ProfileRow, actor: { id: string | null; name: string | null; role: AssessmentActorRole }, reason: string, auto: boolean): Promise<string> {
  const tx = ctx.tx
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`hr:apply:${p.staffId}:${p.cycleId}`}))`)
  if (p.state !== 'open') throw invalidState('portfolio_closed')
  const [existing] = await tx
    .select()
    .from(assessmentApplications)
    .where(and(eq(assessmentApplications.staffId, p.staffId), eq(assessmentApplications.cycleId, p.cycleId), ne(assessmentApplications.state, 'withdrawn')))
    .for('update')
  if (existing && existing.state !== 'returned') throw invalidState('already_submitted')
  const reopenedOk = !!existing && !!p.reopenedUntil && today() <= p.reopenedUntil
  if (!auto && !reopenedOk && !(await submissionOpen(tx, cycle))) throw invalidState('cutoff_passed')
  const { snapshot, hash } = await snapshotOf(tx, cycle, p)
  const kind = await kindOf(tx, cycle.id, p.staffId, p.trackId, p.targetLevel)
  const values = {
    trackId: p.trackId,
    targetLevel: p.targetLevel,
    kind,
    state: 'submitted' as ApplicationState,
    snapshot: snapshot as unknown as Record<string, unknown>,
    snapshotHash: hash,
    autoSubmitted: auto,
    submittedBy: actor.id,
    submittedAt: new Date(),
  }
  let app: AppRow
  if (existing) {
    ;[app] = (await tx
      .update(assessmentApplications)
      .set({ ...values, version: sql`${assessmentApplications.version} + 1`, updatedAt: sql`now()` })
      .where(eq(assessmentApplications.id, existing.id))
      .returning()) as [AppRow]
  } else {
    ;[app] = (await tx
      .insert(assessmentApplications)
      .values({ ...values, cycleId: cycle.id, portfolioId: p.id, staffId: p.staffId, subjectPersonId: staff.personId })
      .returning()) as [AppRow]
  }
  await tx.update(portfolios).set({ state: 'submitted', reopenedUntil: null, version: sql`${portfolios.version} + 1`, updatedAt: sql`now()` }).where(eq(portfolios.id, p.id))
  await decide(tx, app, { stage: 'submit', decision: auto ? 'auto_submitted' : existing ? 'resubmitted' : 'submitted', reason, detail: { snapshotHash: hash }, actor })
  const supervisorId = await supervisorOn(tx, p.staffId, today())
  if (supervisorId) {
    const sup = await staffRow(tx, supervisorId)
    await notifyPerson(ctx, sup, { kind: 'hr_review', title: 'มีใบสมัครประเมินรอการพิจารณา', body: `${staff.displayName} ส่งแฟ้มผลงาน ${cycle.label}`, link: `/staff/reviews?id=${app.id}`, dedupeKey: `hr-review:${app.id}:${app.version}` })
  }
  if (auto) await notifyPerson(ctx, staff, { kind: 'hr_review', title: 'ส่งแฟ้มผลงานให้อัตโนมัติแล้ว', body: `ถึงกำหนดส่งของ ${cycle.label}: ระบบส่งแฟ้มที่ยังเปิดอยู่ให้`, link: '/staff/portfolio', dedupeKey: `hr-autosubmit:${app.id}:${app.version}` })
  return app.id
}

/**
 * The daily job at the cut-off (`hr-assessment-autosubmit`): every open portfolio of a live cycle past its last day to
 * submit, of someone who never submitted (or withdrew) in it, and every returned application whose reopened window
 * has passed, is submitted as it stands. One transaction each; returns how many.
 */
export async function autoSubmit(deps: WorkDeps, date = today()): Promise<number> {
  const db = deps.db
  const cycles = await db.select().from(hrCycles).where(inArray(hrCycles.state, LIVE_CYCLE))
  let n = 0
  for (const cycle of cycles) {
    const by = await submitByOf(db, cycle)
    if (!by || date <= by) continue
    const open = await db.select().from(portfolios).where(and(eq(portfolios.cycleId, cycle.id), eq(portfolios.state, 'open')))
    for (const p of open) {
      const [any] = await db.select({ id: assessmentApplications.id, state: assessmentApplications.state }).from(assessmentApplications).where(and(eq(assessmentApplications.staffId, p.staffId), eq(assessmentApplications.cycleId, cycle.id))).orderBy(desc(assessmentApplications.createdAt))
      // Never submitted: submit. Returned and the window passed: submit again. Withdrawn: the person's choice stands.
      const due = !any ? true : any.state === 'returned' ? !p.reopenedUntil || p.reopenedUntil < date : false
      if (!due) continue
      try {
        await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
          const [fresh] = await ctx.tx.select().from(portfolios).where(eq(portfolios.id, p.id)).for('update')
          if (!fresh || fresh.state !== 'open') return
          const staff = await staffRow(ctx.tx, p.staffId)
          const id = await submitOne(ctx, cycle, fresh, staff, { id: null, name: null, role: 'system' }, 'ถึงกำหนดส่ง', true)
          await audit(ctx.tx, { actorId: null, action: 'application_submit', objectKind: 'assessment_application', objectId: id, ...subjectOf(staff), reason: 'auto-submitted at the cut-off', after: { portfolioId: p.id, auto: true } })
        })
        n++
      } catch (err) {
        if (!(err instanceof HttpError)) throw err
      }
    }
  }
  return n
}

/** The person withdraws before the supervisor decides (an HR admin may for them, with a reason). */
export async function withdrawApplication(deps: WorkDeps, a: HrAccess, id: string, reason: string): Promise<void> {
  await runWork(deps, { id: a.me.id, kind: 'person' }, async (ctx) => {
    const tx = ctx.tx
    const app = await appRow(tx, id, true)
    const roles = await rolesOn(tx, a, app)
    const staff = await staffRow(tx, app.staffId)
    const own = roles.has('own')
    if (!own) {
      if (!a.hrAdmin) throw forbidden()
      await notAboutMe(tx, a.me, staff, app)
      if (!reason.trim()) throw invalidState('reason_required')
    }
    if (app.state !== 'submitted' && app.state !== 'returned') throw invalidState('already_reviewed')
    await tx.update(assessmentApplications).set({ state: 'withdrawn', version: sql`${assessmentApplications.version} + 1`, updatedAt: sql`now()` }).where(eq(assessmentApplications.id, app.id))
    // The portfolio is the person's again (open), editable only while the cut-off allows.
    await tx.update(portfolios).set({ state: 'open', reopenedUntil: null, version: sql`${portfolios.version} + 1`, updatedAt: sql`now()` }).where(and(eq(portfolios.id, app.portfolioId), ne(portfolios.state, 'open')))
    await decide(tx, app, { stage: 'submit', decision: 'withdrawn', reason, actor: { id: a.me.id, name: nameOf(a), role: own ? 'self' : 'hr_admin' } })
    await audit(tx, { actorId: a.me.id, action: 'application_withdraw', objectKind: 'assessment_application', objectId: app.id, ...subjectOf(staff), reason })
  })
}

// ---- the supervisor ----

/**
 * Today's supervisor approves, or returns with a reason (the portfolio reopens until the supervisor review phase
 * closes, else for 14 days). An HR admin may decide on their behalf, with a reason. Never about oneself.
 */
export async function supervisorDecide(deps: WorkDeps, a: HrAccess, id: string, body: SupervisorDecide): Promise<void> {
  await runWork(deps, { id: a.me.id, kind: 'person' }, async (ctx) => {
    const tx = ctx.tx
    const inputHash = hashOf({ op: 'supervisor', id, ...body, commandId: undefined })
    if (await priorReceipt(tx, a.me, body.commandId, inputHash)) return
    const app = await appRow(tx, id, true)
    const roles = await rolesOn(tx, a, app)
    const staff = await staffRow(tx, app.staffId)
    const lead = roles.has('lead')
    if (!lead && !a.hrAdmin) throw forbidden()
    await notAboutMe(tx, a.me, staff, app)
    if (!lead && !body.reason.trim()) throw invalidState('reason_required')
    if (body.decision === 'return' && !body.reason.trim()) throw invalidState('reason_required')
    if (app.state !== 'submitted') throw invalidState('not_awaiting_supervisor')
    const cycle = await cycleRow(tx, app.cycleId)
    const next: ApplicationState = body.decision === 'approve' ? 'supervisor_approved' : 'returned'
    await tx.update(assessmentApplications).set({ state: next, version: sql`${assessmentApplications.version} + 1`, updatedAt: sql`now()` }).where(eq(assessmentApplications.id, app.id))
    let until: string | null = null
    if (next === 'returned') {
      const review = await phaseOf(tx, cycle, 'supervisor_review')
      until = review && review.closesOn >= today() ? review.closesOn : addDays(today(), RETURN_DAYS)
      await tx.update(portfolios).set({ state: 'open', reopenedUntil: until, version: sql`${portfolios.version} + 1`, updatedAt: sql`now()` }).where(eq(portfolios.id, app.portfolioId))
    }
    await decide(tx, app, { stage: 'supervisor', decision: body.decision, reason: body.reason, actor: { id: a.me.id, name: nameOf(a), role: lead ? 'supervisor' : 'hr_admin' }, commandId: body.commandId })
    await auditCommand(tx, { actorId: a.me.id, action: 'application_review', objectKind: 'assessment_application', objectId: app.id, ...subjectOf(staff), reason: body.reason, after: { stage: 'supervisor', decision: body.decision, reopenedUntil: until }, commandId: body.commandId }, inputHash, { ok: true })
    await notifyPerson(ctx, staff, {
      kind: 'hr_review',
      title: next === 'returned' ? 'หัวหน้าส่งแฟ้มผลงานกลับให้แก้ไข' : 'หัวหน้าอนุมัติแฟ้มผลงานแล้ว',
      body: next === 'returned' ? `แก้ไขและส่งใหม่ได้ถึง ${until}: ${body.reason}` : `${cycle.label}: ส่งต่อให้คณะกรรมการแล้ว`,
      link: '/staff/portfolio',
      dedupeKey: `hr-supervisor:${app.id}:${app.version}`,
    })
  })
}

// ---- the committee ----

async function committeeOn(tx: Tx, a: HrAccess, app: AppRow): Promise<{ staff: ProfileRow; alsoSupervisor: boolean }> {
  const roles = await rolesOn(tx, a, app)
  if (!roles.has('committee')) throw forbidden()
  const staff = await staffRow(tx, app.staffId)
  await notAboutMe(tx, a.me, staff, app)
  // A committee member who is also the person's supervisor of record may act (§7.1), and the decision says so (L2).
  return { staff, alsoSupervisor: roles.has('lead') }
}

/** A committee member scores a manual-review criterion (points with a reason): a new decision row, the latest counts. */
export async function manualScore(deps: WorkDeps, a: HrAccess, id: string, body: ManualScoreInput): Promise<void> {
  await runWork(deps, { id: a.me.id, kind: 'person' }, async (ctx) => {
    const tx = ctx.tx
    const inputHash = hashOf({ op: 'manual', id, ...body, commandId: undefined })
    if (await priorReceipt(tx, a.me, body.commandId, inputHash)) return
    const app = await appRow(tx, id, true)
    const { staff, alsoSupervisor } = await committeeOn(tx, a, app)
    if (app.state !== 'supervisor_approved') throw invalidState('not_in_committee_review')
    const snap = app.snapshot as unknown as Snapshot
    const c = snap.criteria.find((x) => x.id === body.criterionId)
    const sets = scoreOf(snap, []).competencies.flatMap((k) => k.criteria)
    const counted = sets.find((x) => x.criterionId === body.criterionId)
    if (!c || !counted) throw notFound()
    if (!c.manualReview) throw invalidState('not_manual_review')
    if (body.points > counted.maxPoints) throw invalidState('above_max_points')
    await decide(tx, app, { stage: 'manual_score', decision: 'scored', reason: body.reason, detail: { criterionId: c.id, points: body.points, alsoSupervisor }, actor: { id: a.me.id, name: nameOf(a), role: 'committee' }, commandId: body.commandId })
    await auditCommand(tx, { actorId: a.me.id, action: 'application_score', objectKind: 'assessment_application', objectId: app.id, ...subjectOf(staff), reason: body.reason, after: { criterion: c.code, points: body.points }, commandId: body.commandId }, inputHash, { ok: true })
  })
}

/**
 * The committee's document review: pass or fail, with a reason, the scorer's result recorded beside it. A pass waits
 * for every manual-review criterion to be scored; the committee may differ from the scorer (people decide, D12), and
 * the reason says why.
 */
export async function committeeDecide(deps: WorkDeps, a: HrAccess, id: string, body: CommitteeDecide): Promise<void> {
  await runWork(deps, { id: a.me.id, kind: 'person' }, async (ctx) => {
    const tx = ctx.tx
    const inputHash = hashOf({ op: 'committee', id, ...body, commandId: undefined })
    if (await priorReceipt(tx, a.me, body.commandId, inputHash)) return
    const app = await appRow(tx, id, true)
    const { staff, alsoSupervisor } = await committeeOn(tx, a, app)
    if (app.state !== 'supervisor_approved') throw invalidState('not_in_committee_review')
    const decisions = await tx.select().from(assessmentDecisions).where(eq(assessmentDecisions.applicationId, app.id)).orderBy(asc(assessmentDecisions.createdAt))
    const score = scoreOf(app.snapshot as unknown as Snapshot, decisions)
    if (body.decision === 'document_pass' && score.pendingManual) throw invalidState('manual_scores_pending')
    const next: ApplicationState = body.decision === 'document_pass' ? 'document_passed' : 'document_failed'
    await tx.update(assessmentApplications).set({ state: next, version: sql`${assessmentApplications.version} + 1`, updatedAt: sql`now()` }).where(eq(assessmentApplications.id, app.id))
    await decide(tx, app, { stage: 'committee', decision: body.decision, reason: body.reason, detail: { alsoSupervisor, scorerPasses: score.passes, competencies: score.competencies.map((c) => ({ code: c.code, points: c.points, maxPoints: c.maxPoints, reaches: c.reaches })) }, actor: { id: a.me.id, name: nameOf(a), role: 'committee' }, commandId: body.commandId })
    await auditCommand(tx, { actorId: a.me.id, action: 'application_review', objectKind: 'assessment_application', objectId: app.id, ...subjectOf(staff), reason: body.reason, after: { stage: 'committee', decision: body.decision, scorerPasses: score.passes, alsoSupervisor }, commandId: body.commandId }, inputHash, { ok: true })
  })
}

// ---- reading ----

type Joined = { app: AppRow; staff: ProfileRow; trackCode: string; trackGroup: string; cycleLabel: string }

async function joined(db: Db | Tx, where: ReturnType<typeof and>): Promise<Joined[]> {
  const rows = await db
    .select({ app: assessmentApplications, staff: staffProfiles, trackCode: careerTracks.code, trackGroup: careerTracks.groupCode, cycleLabel: hrCycles.label })
    .from(assessmentApplications)
    .innerJoin(staffProfiles, eq(staffProfiles.id, assessmentApplications.staffId))
    .innerJoin(careerTracks, eq(careerTracks.id, assessmentApplications.trackId))
    .innerJoin(hrCycles, eq(hrCycles.id, assessmentApplications.cycleId))
    .where(where)
    .orderBy(asc(staffProfiles.displayName))
  return rows
}

const summaryOut = (j: Joined, neutral: boolean): ApplicationSummary => ({
  id: j.app.id,
  cycleId: j.app.cycleId,
  cycleLabel: j.cycleLabel,
  staffId: j.app.staffId,
  name: j.staff.displayName,
  employeeId: j.staff.employeeId,
  trackId: j.app.trackId,
  trackCode: j.trackCode,
  trackGroup: j.trackGroup,
  targetLevel: j.app.targetLevel,
  kind: j.app.kind as ApplicationKind,
  state: shownState(j.app, neutral),
  autoSubmitted: j.app.autoSubmitted,
  submittedAt: j.app.submittedAt.toISOString(),
  flaggedCount: flaggedCount(j.app.snapshot as unknown as Snapshot),
  // Only document passes get an exam group: hidden from the person and the supervisor until a session is set.
  examGroupId: neutral && !j.app.examSessionId ? null : j.app.examGroupId,
})

export type QueueView = 'supervisor' | 'committee' | 'hr'

/**
 * The review queues: a supervisor's team today (not recorded, §7.2), a committee member's track groups (flagged,
 * unreadable and stale evidence first; recorded), HR readers everything (recorded). Withdrawn ones are left out.
 */
export async function applicationQueue(db: Db, a: HrAccess, cycleId: string, view: QueueView): Promise<ApplicationSummary[]> {
  const base = and(eq(assessmentApplications.cycleId, cycleId), ne(assessmentApplications.state, 'withdrawn'))
  let rows: Joined[]
  if (view === 'supervisor') {
    if (!a.profile) throw forbidden()
    const team = await teamOf(db, a.profile.id)
    if (!team.length) throw forbidden()
    rows = await joined(db, and(base, inArray(assessmentApplications.staffId, team.map((t) => t.staffId))))
  } else if (view === 'committee') {
    if (!a.committeeGroups.size) throw forbidden()
    rows = await joined(db, and(base, inArray(careerTracks.groupCode, [...a.committeeGroups]), notInArray(assessmentApplications.state, [...BEFORE_COMMITTEE])))
  } else {
    if (!a.hrReader) throw forbidden()
    rows = await joined(db, base)
  }
  // Nobody sees their own application in a review queue.
  rows = rows.filter((j) => j.staff.personId !== a.me.id && j.app.subjectPersonId !== a.me.id)
  // A supervisor's view is the team's: the committee's steps stay neutral until published (HR readers use view=hr).
  const out = rows.map((j) => summaryOut(j, view === 'supervisor'))
  if (view === 'committee') out.sort((x, y) => Number(y.flaggedCount > 0) - Number(x.flaggedCount > 0))
  if (view !== 'supervisor' && rows.length) await auditReads(db, a, 'view_list', rows.map((j) => ({ id: j.staff.id, personId: j.staff.personId, displayName: j.staff.displayName })), 'assessment_application', { cycleId, view })
  return out
}

const decisionOut = (d: typeof assessmentDecisions.$inferSelect): AssessmentDecision => ({
  id: d.id,
  stage: d.stage as DecisionStage,
  decision: d.decision,
  reason: d.reason,
  actorName: d.actorName,
  actorRole: d.actorRole as AssessmentActorRole,
  createdAt: d.createdAt.toISOString(),
  alsoSupervisor: (d.detail as { alsoSupervisor?: boolean } | null)?.alsoSupervisor === true,
})

/** The current published result of an application (the latest publication's), as the person and readers see it. */
export async function resultsOf(db: Db | Tx, applicationIds: string[]): Promise<Map<string, PublishedResult>> {
  const out = new Map<string, PublishedResult>()
  if (!applicationIds.length) return out
  const rows = await db
    .select({ r: assessmentResults, pub: resultPublications })
    .from(assessmentResults)
    .innerJoin(resultPublications, eq(resultPublications.id, assessmentResults.publicationId))
    .where(inArray(assessmentResults.applicationId, applicationIds))
    .orderBy(asc(assessmentResults.createdAt))
  for (const { r, pub } of rows) {
    out.set(r.applicationId, {
      id: r.id,
      publicationId: pub.id,
      applicationId: r.applicationId,
      outcome: r.outcome as PublishedResult['outcome'],
      levelAwarded: r.levelAwarded,
      examTotal: r.examTotalShown,
      meetingTitle: pub.meetingTitle,
      meetingAt: pub.meetingAt.toISOString(),
      publishedAt: pub.createdAt.toISOString(),
      correction: !!pub.correctsId,
      reason: pub.reason,
    })
  }
  return out
}

/**
 * One application for whoever may read it. The person and their supervisor see the submission, the supervisor's step
 * and the published result; the committee (its groups) and HR admins also see the scorer and every decision; an HR
 * viewer sees the decisions but no scores in progress. Committee and HR reads of someone else's are recorded.
 */
export async function applicationDetail(db: Db, a: HrAccess, id: string): Promise<ApplicationDetail> {
  const app = await appRow(db, id)
  const roles = await rolesOn(db, a, app)
  const [j] = await joined(db, eq(assessmentApplications.id, id))
  const reviewer = (roles.has('committee') || a.hrAdmin) && !roles.has('own')
  // The person never reads the committee's steps on their own application, whatever else they hold.
  const reader = (reviewer || roles.has('hr')) && !roles.has('own')
  // Committee and HR reads are recorded even when the caller is also the supervisor (L2); a supervisor's alone is not.
  if (!roles.has('own') && (roles.has('committee') || roles.has('hr') || !roles.has('lead'))) await auditReads(db, a, 'view', [{ id: j!.staff.id, personId: j!.staff.personId, displayName: j!.staff.displayName }], 'assessment_application')
  const snap = app.snapshot as unknown as Snapshot
  const decisions = await db.select().from(assessmentDecisions).where(eq(assessmentDecisions.applicationId, app.id)).orderBy(asc(assessmentDecisions.createdAt))
  const shown = reader ? decisions : decisions.filter((d) => d.stage === 'submit' || d.stage === 'supervisor' || d.stage === 'publication')
  const result = (await resultsOf(db, [app.id])).get(app.id) ?? null
  let selfOrNot = false
  if (reviewer) selfOrNot = await aboutMe(db, a.me, j!.staff, { subjectPersonId: app.subjectPersonId })
  const canAct = reviewer && !selfOrNot
  return {
    ...summaryOut(j!, !reader),
    portfolioId: app.portfolioId,
    snapshotHash: app.snapshotHash,
    rubricVersionId: snap.rubricVersionId,
    evidence: snap.evidence.map(({ fileId: _f, unreadable: _u, ...e }) => e),
    score: reviewer ? scoreOf(snap, decisions) : null,
    decisions: shown.map((d) => (d.stage === 'manual_score' && !reviewer ? { ...decisionOut(d), reason: '' } : decisionOut(d))),
    can: {
      withdraw: roles.has('own') && (app.state === 'submitted' || app.state === 'returned'),
      supervisor: (roles.has('lead') || a.hrAdmin) && !roles.has('own') && !selfOrNot && app.state === 'submitted',
      committee: roles.has('committee') && canAct && app.state === 'supervisor_approved',
      score: roles.has('committee') && canAct && app.state === 'supervisor_approved',
    },
    result,
  }
}

/** An evidence file as submitted, for whoever may read the application (committee and HR downloads recorded). */
export async function applicationFile(db: Db, a: HrAccess, id: string, itemId: string) {
  const app = await appRow(db, id)
  const roles = await rolesOn(db, a, app)
  const e = (app.snapshot as unknown as Snapshot).evidence.find((x) => x.id === itemId)
  if (!e?.fileId) throw notFound()
  const [f] = await db.select().from(evidenceFiles).where(eq(evidenceFiles.id, e.fileId))
  if (!f || f.purgedAt) throw new HttpError(404, { error: 'not_found', reason: 'purged' })
  if (!roles.has('own') && (roles.has('committee') || roles.has('hr') || !roles.has('lead'))) {
    const s = await staffRow(db, app.staffId)
    await audit(db, { actorId: a.me.id, action: 'view', objectKind: 'evidence_file', objectId: itemId, ...subjectOf(s), after: { applicationId: app.id } })
  }
  return f
}

/** สมรรถนะของฉัน → การประเมิน: my application of a cycle, my exam (published rules and session only), my results. */
export async function myAssessment(db: Db, a: HrAccess, cycleId?: string): Promise<MyAssessment> {
  if (!a.profile) throw notFound()
  const me = a.profile
  const mine = await db.select().from(assessmentApplications).where(eq(assessmentApplications.staffId, me.id)).orderBy(desc(assessmentApplications.createdAt))
  const cycle = cycleId
    ? await cycleRow(db, cycleId)
    : ((await db.select().from(hrCycles).where(inArray(hrCycles.state, LIVE_CYCLE)).orderBy(desc(hrCycles.assessmentFy)).limit(1))[0] ?? null)
  const results = await resultsOf(db, mine.map((m) => m.id))
  if (!cycle) return { cycleId: null, submitBy: null, canSubmit: false, mandatory: false, application: null, exam: null, results: [...results.values()] }
  const current = mine.find((m) => m.cycleId === cycle.id && m.state !== 'withdrawn')
  const [mandatory] = await db.select({ id: mandatorySittings.id }).from(mandatorySittings).where(and(eq(mandatorySittings.cycleId, cycle.id), eq(mandatorySittings.staffId, me.id)))
  const [open] = await db.select().from(portfolios).where(and(eq(portfolios.staffId, me.id), eq(portfolios.cycleId, cycle.id), eq(portfolios.state, 'open')))
  const reopenedOk = !!open?.reopenedUntil && today() <= open.reopenedUntil
  const canSubmit = !!open && (!current || current.state === 'returned') && ((await submissionOpen(db, cycle)) || reopenedOk)
  let exam: MyAssessment['exam'] = null
  if (current?.examGroupId && current.examSessionId) {
    const [g] = await db.select().from(examGroups).where(eq(examGroups.id, current.examGroupId))
    const [session] = current.examSessionId ? await db.select().from(examSessions).where(eq(examSessions.id, current.examSessionId)) : []
    exam = {
      group: g!.title,
      mode: g!.mode as 'computer' | 'oral' | 'pitching',
      config: await publishedConfig(db, g!.id),
      session: session ? { id: session.id, startsAt: session.startsAt.toISOString(), endsAt: session.endsAt.toISOString(), place: session.place, agendaId: session.agendaId } : null,
    }
  }
  return {
    cycleId: cycle.id,
    submitBy: await submitByOf(db, cycle),
    canSubmit,
    mandatory: !!mandatory,
    application: current ? await applicationDetail(db, a, current.id) : null,
    exam,
    results: [...results.values()],
  }
}

