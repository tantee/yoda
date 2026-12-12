import type { ExamAssign, ExamCandidate, ExamConfig, ExamConfigInput, ExamFinalize, ExamGroup, ExamGroupInput, ExamScoresInput, ExamSessionInput, ApplicationKind } from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNotNull, isNull, max, sql } from 'drizzle-orm'
import { forbidden, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agendas, assessmentApplications, careerTracks, examComponents, examConfigs, examGroups, examScores, examSessions, hrCycles, staffProfiles } from '../db/schema.js'
import { runWork, type WorkDeps } from '../work/context.js'
import { appRow, decide, notAboutMe, staffRow, subjectOf } from './assessment.js'
import { auditCommand, hashOf, priorReceipt } from './competency.js'
import { cut2, examResult, hundredths, weightsTotal100 } from './scorer.js'
import { audit, auditReads, type HrAccess } from './service.js'

/**
 * Exams (proposal §6.4, D13): groups by track group and mode, versioned configurations (components whose weights
 * total 100, the pass total per target level: data per cycle, D10), sessions, and score entry. Nobody takes an exam
 * in Yoda: the committee enters scores after it.
 *
 * Drafts never leave these endpoints, which only HR admins (manage) and committee members of the group (score) reach;
 * staff see the published configuration and their session (assessment.ts `myAssessment`), and the outcome only once
 * published. A final score never changes (a trigger); a correction is a new publication.
 */

type GroupRow = typeof examGroups.$inferSelect
type ConfigRow = typeof examConfigs.$inferSelect

const num = (v: string | null): number | null => (v === null ? null : Number(v))

async function configOut(db: Db | Tx, c: ConfigRow): Promise<ExamConfig> {
  const comps = await db.select().from(examComponents).where(eq(examComponents.configId, c.id)).orderBy(asc(examComponents.ordinal))
  return {
    id: c.id,
    version: c.version,
    components: comps.map((x) => ({ id: x.id, ordinal: x.ordinal, name: x.name, maxScore: Number(x.maxScore), weight: Number(x.weight), minPercent: num(x.minPercent) })),
    passRules: c.passRules as ExamConfig['passRules'],
    publishedAt: c.publishedAt?.toISOString() ?? null,
    reason: c.reason,
  }
}

/** The group's latest published configuration (what staff see before the exam). */
export async function publishedConfig(db: Db | Tx, groupId: string): Promise<ExamConfig | null> {
  const [c] = await db.select().from(examConfigs).where(and(eq(examConfigs.groupId, groupId), isNotNull(examConfigs.publishedAt))).orderBy(desc(examConfigs.version)).limit(1)
  return c ? configOut(db, c) : null
}

async function groupRow(db: Db | Tx, id: string, lock = false): Promise<GroupRow> {
  const q = db.select().from(examGroups).where(eq(examGroups.id, id))
  const [g] = lock ? await q.for('update') : await q
  if (!g) throw notFound()
  return g
}

/** HR admins manage every group; a committee member scores in their groups; anyone else gets 404. */
function accessTo(a: HrAccess, g: GroupRow): { manage: boolean; score: boolean } {
  const out = { manage: a.hrAdmin, score: a.committeeGroups.has(g.trackGroup) }
  if (!out.manage && !out.score) throw notFound()
  return out
}

async function candidatesOf(db: Db | Tx, a: HrAccess, g: GroupRow, config: ExamConfig | null): Promise<ExamCandidate[]> {
  const rows = await db
    .select({ app: assessmentApplications, staff: staffProfiles, trackCode: careerTracks.code })
    .from(assessmentApplications)
    .innerJoin(staffProfiles, eq(staffProfiles.id, assessmentApplications.staffId))
    .innerJoin(careerTracks, eq(careerTracks.id, assessmentApplications.trackId))
    .where(eq(assessmentApplications.examGroupId, g.id))
    .orderBy(asc(staffProfiles.displayName))
  const ids = rows.map((r) => r.app.id)
  const scores = ids.length ? await db.select().from(examScores).where(inArray(examScores.applicationId, ids)) : []
  const configs = new Map<string, ExamConfig>()
  if (config) configs.set(config.id, config)
  const out: ExamCandidate[] = []
  for (const { app, staff, trackCode } of rows) {
    // Dual roles: a candidate's own scores never reach them through the committee's or HR admins' view.
    const mine = staff.personId === a.me.id || app.subjectPersonId === a.me.id
    const cfgId = app.examConfigId ?? config?.id ?? null
    if (cfgId && !configs.has(cfgId)) {
      const [c] = await db.select().from(examConfigs).where(eq(examConfigs.id, cfgId))
      if (c) configs.set(cfgId, await configOut(db, c))
    }
    const cfg = cfgId ? (configs.get(cfgId) ?? null) : null
    const own = scores.filter((s) => s.applicationId === app.id)
    const entries = mine ? [] : (cfg?.components ?? []).map((c) => {
      const s = own.find((x) => x.componentId === c.id)
      return { componentId: c.id, score: s ? Number(s.score) : null, state: (s?.state ?? null) as 'draft' | 'final' | null }
    })
    let total: string | null = null
    let passes: boolean | null = null
    const rule = cfg?.passRules[String(app.targetLevel) as '1']
    if (!mine && cfg && rule && own.length) {
      const r = examResult(cfg.components, new Map(own.map((s) => [s.componentId, s.score])), rule)
      total = cut2(r.total)
      passes = app.examAbsent ? false : r.passes
    }
    out.push({
      applicationId: app.id,
      name: staff.displayName,
      employeeId: staff.employeeId,
      trackCode,
      targetLevel: app.targetLevel,
      kind: app.kind as ApplicationKind,
      sessionId: app.examSessionId,
      scores: entries,
      finalized: !!app.examFinalizedAt,
      absent: app.examAbsent,
      total,
      passes,
    })
  }
  return out
}

async function groupOut(db: Db | Tx, a: HrAccess, g: GroupRow): Promise<ExamGroup> {
  const { manage } = accessTo(a, g)
  const [published, [draft], sessions] = await Promise.all([
    publishedConfig(db, g.id),
    db.select().from(examConfigs).where(and(eq(examConfigs.groupId, g.id), isNull(examConfigs.publishedAt))),
    db.select().from(examSessions).where(eq(examSessions.groupId, g.id)).orderBy(asc(examSessions.startsAt)),
  ])
  const candidates = await candidatesOf(db, a, g, published)
  const eligible = manage
    ? (
        await db
          .select({ app: assessmentApplications, name: staffProfiles.displayName, personId: staffProfiles.personId, trackCode: careerTracks.code })
          .from(assessmentApplications)
          .innerJoin(staffProfiles, eq(staffProfiles.id, assessmentApplications.staffId))
          .innerJoin(careerTracks, eq(careerTracks.id, assessmentApplications.trackId))
          .where(and(eq(assessmentApplications.cycleId, g.cycleId), eq(assessmentApplications.state, 'document_passed'), eq(careerTracks.groupCode, g.trackGroup), isNull(assessmentApplications.examGroupId)))
          .orderBy(asc(staffProfiles.displayName))
      ).map((r) => ({ applicationId: r.app.id, name: r.name, trackCode: r.trackCode, targetLevel: r.app.targetLevel }))
    : []
  return {
    id: g.id,
    cycleId: g.cycleId,
    trackGroup: g.trackGroup,
    mode: g.mode as ExamGroup['mode'],
    title: g.title,
    config: published,
    draft: manage && draft ? await configOut(db, draft) : null,
    sessions: sessions.map((s) => ({ id: s.id, startsAt: s.startsAt.toISOString(), endsAt: s.endsAt.toISOString(), place: s.place, agendaId: s.agendaId })),
    candidates,
    eligible,
    canManage: manage,
  }
}

/** The exam groups of a cycle the caller may see (all for HR admins, their groups for committee members). Recorded. */
export async function listExamGroups(db: Db, a: HrAccess, cycleId: string): Promise<ExamGroup[]> {
  if (!a.hrAdmin && !a.committeeGroups.size) throw forbidden()
  const rows = await db.select().from(examGroups).where(eq(examGroups.cycleId, cycleId)).orderBy(asc(examGroups.trackGroup), asc(examGroups.createdAt))
  const mine = rows.filter((g) => a.hrAdmin || a.committeeGroups.has(g.trackGroup))
  const out = await Promise.all(mine.map((g) => groupOut(db, a, g)))
  const people = out.flatMap((g) => g.candidates.map((c) => c.applicationId))
  if (people.length) {
    const subjects = await db
      .select({ id: staffProfiles.id, personId: staffProfiles.personId, displayName: staffProfiles.displayName })
      .from(assessmentApplications)
      .innerJoin(staffProfiles, eq(staffProfiles.id, assessmentApplications.staffId))
      .where(inArray(assessmentApplications.id, people))
    await auditReads(db, a, 'view_list', subjects, 'exam_scores', { cycleId })
  }
  return out
}

export async function examGroupDetail(db: Db, a: HrAccess, id: string): Promise<ExamGroup> {
  const g = await groupRow(db, id)
  return groupOut(db, a, g)
}

function requireAdmin(a: HrAccess): void {
  if (!a.hrAdmin) throw forbidden()
}

export async function createExamGroup(deps: WorkDeps, a: HrAccess, input: ExamGroupInput): Promise<string> {
  requireAdmin(a)
  return deps.db.transaction(async (tx) => {
    const [cycle] = await tx.select().from(hrCycles).where(eq(hrCycles.id, input.cycleId))
    if (!cycle) throw notFound()
    const [track] = await tx.select({ id: careerTracks.id }).from(careerTracks).where(eq(careerTracks.groupCode, input.trackGroup)).limit(1)
    if (!track) throw invalidState('unknown_track_group')
    const [g] = await tx.insert(examGroups).values({ ...input, createdBy: a.me.id }).returning()
    await audit(tx, { actorId: a.me.id, action: 'exam_group', objectKind: 'exam_group', objectId: g!.id, after: { cycle: cycle.label, ...input } })
    return g!.id
  })
}

/** Saves the group's draft configuration (a new version after the last published one). */
export async function saveExamDraft(deps: WorkDeps, a: HrAccess, groupId: string, input: ExamConfigInput): Promise<ExamGroup> {
  requireAdmin(a)
  await deps.db.transaction(async (tx) => {
    const g = await groupRow(tx, groupId, true)
    const [draft] = await tx.select().from(examConfigs).where(and(eq(examConfigs.groupId, g.id), isNull(examConfigs.publishedAt)))
    let id: string
    if (draft) {
      await tx.delete(examComponents).where(eq(examComponents.configId, draft.id))
      await tx.update(examConfigs).set({ passRules: input.passRules, reason: input.reason }).where(eq(examConfigs.id, draft.id))
      id = draft.id
    } else {
      const [{ v }] = (await tx.select({ v: max(examConfigs.version) }).from(examConfigs).where(eq(examConfigs.groupId, g.id))) as [{ v: number | null }]
      const [c] = await tx.insert(examConfigs).values({ groupId: g.id, version: (v ?? 0) + 1, passRules: input.passRules, reason: input.reason, createdBy: a.me.id }).returning()
      id = c!.id
    }
    await tx.insert(examComponents).values(
      input.components.map((c, i) => ({ configId: id, ordinal: i + 1, name: c.name, maxScore: c.maxScore.toFixed(2), weight: c.weight.toFixed(2), minPercent: c.minPercent === null ? null : c.minPercent.toFixed(2) })),
    )
    await audit(tx, { actorId: a.me.id, action: 'exam_config', objectKind: 'exam_config', objectId: id, reason: input.reason, after: { group: g.title, draft: true, components: input.components.length, passRules: input.passRules } })
  })
  return examGroupDetail(deps.db, a, groupId)
}

/** Publishes the draft: weights total exactly 100 and a pass rule for at least one level, or 409. Never changes after. */
export async function publishExamConfig(deps: WorkDeps, a: HrAccess, groupId: string, reason: string): Promise<ExamGroup> {
  requireAdmin(a)
  await deps.db.transaction(async (tx) => {
    const g = await groupRow(tx, groupId, true)
    const [draft] = await tx.select().from(examConfigs).where(and(eq(examConfigs.groupId, g.id), isNull(examConfigs.publishedAt)))
    if (!draft) throw invalidState('no_draft')
    const comps = await tx.select().from(examComponents).where(eq(examComponents.configId, draft.id))
    if (!comps.length || !weightsTotal100(comps)) throw invalidState('weights_not_100')
    if (!Object.values(draft.passRules).some(Boolean)) throw invalidState('no_pass_rule')
    await tx.update(examConfigs).set({ publishedAt: new Date(), publishedBy: a.me.id, reason: reason || draft.reason }).where(eq(examConfigs.id, draft.id))
    await audit(tx, { actorId: a.me.id, action: 'exam_config', objectKind: 'exam_config', objectId: draft.id, reason, after: { group: g.title, published: true, version: draft.version } })
  })
  return examGroupDetail(deps.db, a, groupId)
}

export async function addExamSession(deps: WorkDeps, a: HrAccess, groupId: string, input: ExamSessionInput): Promise<ExamGroup> {
  requireAdmin(a)
  await deps.db.transaction(async (tx) => {
    const g = await groupRow(tx, groupId)
    if (Date.parse(input.endsAt) <= Date.parse(input.startsAt)) throw invalidState('bad_dates')
    if (input.agendaId) {
      const [m] = await tx.select({ id: agendas.id }).from(agendas).where(eq(agendas.id, input.agendaId))
      if (!m) throw notFound()
    }
    const [s] = await tx.insert(examSessions).values({ groupId: g.id, startsAt: new Date(input.startsAt), endsAt: new Date(input.endsAt), place: input.place, agendaId: input.agendaId }).returning()
    await audit(tx, { actorId: a.me.id, action: 'exam_session', objectKind: 'exam_session', objectId: s!.id, after: { group: g.title, startsAt: input.startsAt, place: input.place } })
  })
  return examGroupDetail(deps.db, a, groupId)
}

/** Puts an application that passed the document review into the group (and a session), or moves its session. */
export async function assignCandidate(deps: WorkDeps, a: HrAccess, groupId: string, input: ExamAssign): Promise<ExamGroup> {
  requireAdmin(a)
  await runWork(deps, { id: a.me.id, kind: 'person' }, async (ctx) => {
    const tx = ctx.tx
    const g = await groupRow(tx, groupId)
    const app = await appRow(tx, input.applicationId, true)
    const staff = await staffRow(tx, app.staffId)
    await notAboutMe(tx, a.me, staff, app)
    const [track] = await tx.select({ g: careerTracks.groupCode }).from(careerTracks).where(eq(careerTracks.id, app.trackId))
    if (app.cycleId !== g.cycleId || track?.g !== g.trackGroup) throw invalidState('wrong_group')
    if (app.state === 'exam') {
      if (app.examGroupId !== g.id || app.examFinalizedAt) throw invalidState('already_assigned')
    } else if (app.state !== 'document_passed') throw invalidState('not_document_passed')
    if (input.sessionId) {
      const [s] = await tx.select({ id: examSessions.id }).from(examSessions).where(and(eq(examSessions.id, input.sessionId), eq(examSessions.groupId, g.id)))
      if (!s) throw notFound()
    }
    await tx.update(assessmentApplications).set({ state: 'exam', examGroupId: g.id, examSessionId: input.sessionId, version: sql`${assessmentApplications.version} + 1`, updatedAt: sql`now()` }).where(eq(assessmentApplications.id, app.id))
    await decide(tx, app, { stage: 'exam', decision: 'assigned', detail: { groupId: g.id, sessionId: input.sessionId }, actor: { id: a.me.id, name: a.profile?.displayName ?? a.me.displayName, role: 'hr_admin' } })
    await audit(tx, { actorId: a.me.id, action: 'exam_assign', objectKind: 'assessment_application', objectId: app.id, ...subjectOf(staff), after: { group: g.title, sessionId: input.sessionId } })
  })
  return examGroupDetail(deps.db, a, groupId)
}

/** The committee member of the group, never about themselves, on an application still in the exam and not final. */
async function scorable(tx: Tx, a: HrAccess, applicationId: string) {
  const app = await appRow(tx, applicationId, true)
  if (!app.examGroupId) throw notFound()
  const g = await groupRow(tx, app.examGroupId)
  if (!a.committeeGroups.has(g.trackGroup)) throw a.hrAdmin ? forbidden() : notFound()
  const staff = await staffRow(tx, app.staffId)
  await notAboutMe(tx, a.me, staff, app)
  if (app.state !== 'exam' || app.examFinalizedAt) throw invalidState('exam_closed')
  const config = app.examConfigId ? (await tx.select().from(examConfigs).where(eq(examConfigs.id, app.examConfigId)))[0] : (await tx.select().from(examConfigs).where(and(eq(examConfigs.groupId, g.id), isNotNull(examConfigs.publishedAt))).orderBy(desc(examConfigs.version)).limit(1))[0]
  if (!config) throw invalidState('no_published_config')
  const comps = await tx.select().from(examComponents).where(eq(examComponents.configId, config.id))
  return { app, g, staff, config, comps }
}

/** Enters (or changes) draft scores; the configuration in use is fixed at the first score. */
export async function enterScores(deps: WorkDeps, a: HrAccess, applicationId: string, input: ExamScoresInput): Promise<void> {
  await runWork(deps, { id: a.me.id, kind: 'person' }, async (ctx) => {
    const tx = ctx.tx
    const inputHash = hashOf({ op: 'scores', applicationId, ...input, commandId: undefined })
    if (await priorReceipt(tx, a.me, input.commandId, inputHash)) return
    const { app, staff, config, comps } = await scorable(tx, a, applicationId)
    for (const s of input.scores) {
      const c = comps.find((x) => x.id === s.componentId)
      if (!c) throw invalidState('unknown_component')
      if (hundredths(s.score.toFixed(2)) > hundredths(c.maxScore)) throw invalidState('above_max_score')
      await tx
        .insert(examScores)
        .values({ applicationId: app.id, componentId: c.id, score: s.score.toFixed(2), enteredBy: a.me.id })
        .onConflictDoUpdate({ target: [examScores.applicationId, examScores.componentId], set: { score: s.score.toFixed(2), enteredBy: a.me.id, updatedAt: sql`now()` } })
    }
    if (!app.examConfigId) await tx.update(assessmentApplications).set({ examConfigId: config.id, updatedAt: sql`now()` }).where(eq(assessmentApplications.id, app.id))
    await auditCommand(tx, { actorId: a.me.id, action: 'exam_score', objectKind: 'assessment_application', objectId: app.id, ...subjectOf(staff), after: { components: input.scores.length, draft: true }, commandId: input.commandId }, inputHash, { ok: true })
  })
}

/**
 * Finalizes an application's exam: every component scored (or absent, with a reason) and a pass rule for the target
 * level. Its scores become final (never changed again) and it waits for publication.
 */
export async function finalizeExam(deps: WorkDeps, a: HrAccess, applicationId: string, input: ExamFinalize): Promise<void> {
  await runWork(deps, { id: a.me.id, kind: 'person' }, async (ctx) => {
    const tx = ctx.tx
    const inputHash = hashOf({ op: 'finalize', applicationId, ...input, commandId: undefined })
    if (await priorReceipt(tx, a.me, input.commandId, inputHash)) return
    const { app, staff, config, comps } = await scorable(tx, a, applicationId)
    if (!config.passRules[String(app.targetLevel)]) throw invalidState('no_pass_rule')
    const scores = await tx.select().from(examScores).where(eq(examScores.applicationId, app.id))
    if (input.absent) {
      if (!input.reason.trim()) throw invalidState('reason_required')
    } else if (comps.some((c) => !scores.some((s) => s.componentId === c.id))) throw invalidState('scores_missing')
    await tx.update(examScores).set({ state: 'final' }).where(eq(examScores.applicationId, app.id))
    await tx.update(assessmentApplications).set({ examConfigId: config.id, examFinalizedAt: new Date(), examAbsent: input.absent, version: sql`${assessmentApplications.version} + 1`, updatedAt: sql`now()` }).where(eq(assessmentApplications.id, app.id))
    await decide(tx, app, { stage: 'exam', decision: input.absent ? 'absent' : 'finalized', reason: input.reason, actor: { id: a.me.id, name: a.profile?.displayName ?? a.me.displayName, role: 'committee' }, commandId: input.commandId })
    await auditCommand(tx, { actorId: a.me.id, action: 'exam_finalize', objectKind: 'assessment_application', objectId: app.id, ...subjectOf(staff), reason: input.reason, after: { absent: input.absent, configVersion: config.version }, commandId: input.commandId }, inputHash, { ok: true })
  })
}
