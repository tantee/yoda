import {
  CYCLE_MOVES,
  CYCLE_PHASES,
  type CalendarEvent,
  type Cycle,
  type CycleDetail,
  type CycleInput,
  type CyclePatch,
  type CyclePhase,
  type CyclePhaseKind,
  type CycleState,
  type Me,
  type RubricState,
  type SkillReleaseDetail,
  type SkillReleaseInfo,
  type TimelinePublish,
} from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, gte, or, sql } from 'drizzle-orm'
import type { AppDeps } from '../app.js'
import { invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { certPolicies, hrCyclePhases, hrCycles, hrGrants, people, reportingLines, rubricVersions, skillReleases, skillRevisions, skills, staffProfiles } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import { bangkokDate } from '../status/health.js'
import { addDays } from '../timesheet/service.js'
import { runWork } from '../work/context.js'
import { auditCommand, hashOf, priorReceipt } from './competency.js'
import { audit, hrAccess, staffModuleOn, versionConflict } from './service.js'

/**
 * Cycles (proposal §2.1, §6.2, §8): an assessment fiscal year and a certification fiscal year kept apart, a timeline
 * of ten phases an HR admin publishes (each publish a new revision; earlier ones stay, a change needs a reason),
 * the frozen skill release of the cycle, and the phases as calendar markers and reminders for everyone in the
 * directory. Dates are Asia/Bangkok, both days included.
 */

type CycleRow = typeof hrCycles.$inferSelect

export const PHASE_TH: Record<CyclePhaseKind, string> = {
  skill_revision: 'ทบทวนทักษะ',
  supervisor_planning: 'หัวหน้างานวางแผน',
  portfolio: 'สะสมแฟ้มผลงาน',
  submission: 'ยื่นแฟ้มผลงาน',
  supervisor_review: 'หัวหน้างานตรวจ',
  committee_review: 'กรรมการตรวจ',
  exam_registration: 'สมัครสอบ',
  exam_sessions: 'สอบ',
  results: 'ประกาศผล',
  certification_effective: 'การรับรองมีผล',
}

const phaseOrder = (p: string) => CYCLE_PHASES.indexOf(p as CyclePhaseKind)
const LIVE: CycleState[] = ['published', 'active']

async function phasesOf(db: Db | Tx, rows: CycleRow[]): Promise<Map<string, CyclePhase[]>> {
  const live = rows.filter((r) => r.timelineRevision > 0)
  if (!live.length) return new Map()
  const list = await db
    .select()
    .from(hrCyclePhases)
    .where(or(...live.map((r) => and(eq(hrCyclePhases.cycleId, r.id), eq(hrCyclePhases.revision, r.timelineRevision)))))
  const out = new Map<string, CyclePhase[]>()
  for (const p of list.sort((a, b) => phaseOrder(a.phase) - phaseOrder(b.phase))) {
    const l = out.get(p.cycleId) ?? []
    l.push({ phase: p.phase as CyclePhaseKind, opensOn: p.opensOn, closesOn: p.closesOn })
    out.set(p.cycleId, l)
  }
  return out
}

async function cyclesOut(db: Db | Tx, rows: CycleRow[]): Promise<Cycle[]> {
  if (!rows.length) return []
  const policyIds = rows.map((r) => r.policyId).filter((x): x is string => !!x)
  const rubricIds = rows.map((r) => r.rubricVersionId).filter((x): x is string => !!x)
  const [phases, policies, rubrics, releases] = await Promise.all([
    phasesOf(db, rows),
    policyIds.length ? db.select({ id: certPolicies.id, version: certPolicies.version, label: certPolicies.label }).from(certPolicies).where(inArray(certPolicies.id, policyIds)) : [],
    rubricIds.length ? db.select({ id: rubricVersions.id, label: rubricVersions.label, state: rubricVersions.state }).from(rubricVersions).where(inArray(rubricVersions.id, rubricIds)) : [],
    db.select({ id: skillReleases.id, cycleId: skillReleases.cycleId }).from(skillReleases).where(inArray(skillReleases.cycleId, rows.map((r) => r.id))),
  ])
  const policy = new Map(policies.map((p) => [p.id, p]))
  const rubric = new Map(rubrics.map((r) => [r.id, { ...r, state: r.state as RubricState }]))
  const release = new Map(releases.map((r) => [r.cycleId, r.id]))
  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    assessmentFy: r.assessmentFy,
    certificationFy: r.certificationFy,
    state: r.state as CycleState,
    policy: r.policyId ? (policy.get(r.policyId) ?? null) : null,
    rubric: r.rubricVersionId ? (rubric.get(r.rubricVersionId) ?? null) : null,
    timelineRevision: r.timelineRevision,
    phases: phases.get(r.id) ?? [],
    releaseId: release.get(r.id) ?? null,
    version: r.version,
    createdAt: r.createdAt.toISOString(),
  }))
}

/** Cycles: HR readers see drafts too; everyone else published ones onwards. */
export async function listCycles(db: Db | Tx, reader: boolean): Promise<Cycle[]> {
  const rows = await db.select().from(hrCycles).orderBy(desc(hrCycles.assessmentFy), desc(hrCycles.createdAt))
  return cyclesOut(db, reader ? rows : rows.filter((r) => r.state !== 'draft'))
}

export async function cycleDetail(db: Db | Tx, id: string, reader: boolean): Promise<CycleDetail> {
  const [row] = await db.select().from(hrCycles).where(eq(hrCycles.id, id))
  if (!row || (!reader && row.state === 'draft')) throw notFound()
  const [cycle] = await cyclesOut(db, [row])
  const all = await db.select().from(hrCyclePhases).where(eq(hrCyclePhases.cycleId, id)).orderBy(desc(hrCyclePhases.revision))
  const publisherIds = [...new Set(all.map((p) => p.publishedBy).filter((x): x is string => !!x))]
  const who = new Map(publisherIds.length ? (await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, publisherIds))).map((p) => [p.id, p.name]) : [])
  const revisions = new Map<number, CycleDetail['revisions'][number]>()
  for (const p of all) {
    const r = revisions.get(p.revision) ?? { revision: p.revision, publishedBy: p.publishedBy ? (who.get(p.publishedBy) ?? null) : null, publishedAt: p.publishedAt.toISOString(), reason: p.reason, phases: [] }
    r.phases.push({ phase: p.phase as CyclePhaseKind, opensOn: p.opensOn, closesOn: p.closesOn })
    revisions.set(p.revision, r)
  }
  for (const r of revisions.values()) r.phases.sort((a, b) => phaseOrder(a.phase) - phaseOrder(b.phase))
  return { ...cycle!, revisions: [...revisions.values()] }
}

async function checkRefs(tx: Tx, policyId: string | null | undefined, rubricVersionId: string | null | undefined): Promise<void> {
  if (policyId) {
    const [p] = await tx.select({ id: certPolicies.id }).from(certPolicies).where(eq(certPolicies.id, policyId))
    if (!p) throw invalidState('unknown_policy')
  }
  if (rubricVersionId) {
    const [r] = await tx.select({ state: rubricVersions.state }).from(rubricVersions).where(eq(rubricVersions.id, rubricVersionId))
    if (!r) throw invalidState('unknown_rubric')
    if (r.state !== 'approved') throw invalidState('rubric_not_approved')
  }
}

const cycleFields = (r: Pick<CycleRow, 'label' | 'assessmentFy' | 'certificationFy' | 'state' | 'policyId' | 'rubricVersionId'>) => ({
  label: r.label,
  assessmentFy: r.assessmentFy,
  certificationFy: r.certificationFy,
  state: r.state,
  policyId: r.policyId,
  rubricVersionId: r.rubricVersionId,
})

export async function createCycle(tx: Tx, me: Me, input: CycleInput): Promise<Cycle> {
  if (input.certificationFy < input.assessmentFy) throw invalidState('certification_before_assessment')
  await checkRefs(tx, input.policyId, input.rubricVersionId)
  const [row] = await tx.insert(hrCycles).values({ ...input, createdBy: me.id }).returning()
  await audit(tx, { actorId: me.id, action: 'cycle_create', objectKind: 'cycle', objectId: row!.id, after: cycleFields(row!) })
  return (await cyclesOut(tx, [row!]))[0]!
}

async function lockCycle(tx: Tx, id: string): Promise<CycleRow> {
  const [row] = await tx.select().from(hrCycles).where(eq(hrCycles.id, id)).for('update')
  if (!row) throw notFound()
  return row
}

/** Label, policy, rubric, or a move (published → active → closed → archived; a closed cycle may reopen with a reason). */
export async function updateCycle(tx: Tx, me: Me, id: string, patch: CyclePatch): Promise<Cycle> {
  const row = await lockCycle(tx, id)
  if (row.version !== patch.version) throw versionConflict(row.version)
  if (row.state === 'archived') throw invalidState('cycle_archived')
  const { version: _v, reason, ...set } = patch
  if (set.state && set.state !== row.state) {
    if (!CYCLE_MOVES[row.state as CycleState].includes(set.state)) throw invalidState('bad_move')
    if (row.state === 'closed' && set.state === 'active' && !reason) throw invalidState('reason_required')
  }
  await checkRefs(tx, set.policyId, set.rubricVersionId)
  const [out] = await tx
    .update(hrCycles)
    .set({ ...set, version: sql`${hrCycles.version} + 1`, updatedAt: sql`now()` })
    .where(eq(hrCycles.id, id))
    .returning()
  await audit(tx, { actorId: me.id, action: 'cycle_update', objectKind: 'cycle', objectId: id, reason, before: cycleFields(row), after: cycleFields(out!) })
  return (await cyclesOut(tx, [out!]))[0]!
}

/**
 * Publish the timeline: a new revision of every phase given (earlier revisions stay). The first publish makes a
 * draft cycle published; each later one needs a reason. A closed or archived cycle's timeline is final.
 */
export async function publishTimeline(tx: Tx, me: Me, id: string, body: TimelinePublish): Promise<CycleDetail> {
  const row = await lockCycle(tx, id)
  if (row.version !== body.version) throw versionConflict(row.version)
  if (row.state === 'closed' || row.state === 'archived') throw invalidState('cycle_closed')
  if (row.timelineRevision > 0 && !body.reason) throw invalidState('reason_required')
  const revision = row.timelineRevision + 1
  const before = (await phasesOf(tx, [row])).get(row.id) ?? []
  await tx.insert(hrCyclePhases).values(body.phases.map((p) => ({ cycleId: id, revision, phase: p.phase, opensOn: p.opensOn, closesOn: p.closesOn, publishedBy: me.id, reason: body.reason })))
  await tx
    .update(hrCycles)
    .set({ timelineRevision: revision, state: row.state === 'draft' ? 'published' : row.state, version: sql`${hrCycles.version} + 1`, updatedAt: sql`now()` })
    .where(eq(hrCycles.id, id))
  await audit(tx, { actorId: me.id, action: 'timeline_publish', objectKind: 'cycle', objectId: id, reason: body.reason, before: { revision: row.timelineRevision, phases: before }, after: { revision, phases: body.phases } })
  return cycleDetail(tx, id, true)
}

// ---- skill releases ----

/**
 * Freeze the cycle's skill release: every approved skill's current revision with its content hash, compared with
 * the previous release. Once per cycle, immutable (a trigger refuses changes); a repeat of the same command returns
 * the first answer.
 */
export async function freezeRelease(tx: Tx, me: Me, cycleId: string, body: { commandId: string; reason: string }): Promise<SkillReleaseDetail> {
  const inputHash = hashOf({ op: 'freeze', cycleId, reason: body.reason })
  const prior = await priorReceipt<{ releaseId: string }>(tx, me, body.commandId, inputHash)
  if (prior) return releaseDetail(tx, prior.releaseId)
  const cycle = await lockCycle(tx, cycleId)
  if (!LIVE.includes(cycle.state as CycleState)) throw invalidState('cycle_not_published')
  const [exists] = await tx.select({ id: skillReleases.id }).from(skillReleases).where(eq(skillReleases.cycleId, cycleId))
  if (exists) throw invalidState('already_frozen')
  // No registry write may slip in between reading the approved set and storing it.
  await tx.execute(sql`lock table skills in share mode`)
  const approved = await tx
    .select({ skillId: skills.id, revisionId: skillRevisions.id, hash: skillRevisions.contentHash })
    .from(skills)
    .innerJoin(skillRevisions, eq(skillRevisions.id, skills.currentRevisionId))
    .where(eq(skills.state, 'approved'))
    .orderBy(asc(skills.code))
  const [previous] = await tx.select({ id: skillReleases.id }).from(skillReleases).orderBy(desc(skillReleases.frozenAt)).limit(1)
  const [row] = await tx
    .insert(skillReleases)
    .values({
      cycleId,
      previousId: previous?.id ?? null,
      revisionIds: approved.map((a) => a.revisionId),
      hashes: Object.fromEntries(approved.map((a) => [a.skillId, a.hash])),
      frozenBy: me.id,
      commandId: body.commandId,
    })
    .returning({ id: skillReleases.id })
  await auditCommand(
    tx,
    { actorId: me.id, action: 'release_freeze', objectKind: 'release', objectId: row!.id, reason: body.reason, after: { cycleId, count: approved.length, previousId: previous?.id ?? null }, commandId: body.commandId },
    inputHash,
    { releaseId: row!.id },
  )
  return releaseDetail(tx, row!.id)
}

export async function releaseDetail(db: Db | Tx, id: string): Promise<SkillReleaseDetail> {
  const [rel] = await db.select().from(skillReleases).where(eq(skillReleases.id, id))
  if (!rel) throw notFound()
  const [prev] = rel.previousId ? await db.select().from(skillReleases).where(eq(skillReleases.id, rel.previousId)) : []
  const revIds = [...rel.revisionIds, ...(prev?.revisionIds ?? [])]
  const revs = revIds.length ? await db.select({ id: skillRevisions.id, skillId: skillRevisions.skillId, seq: skillRevisions.seq, title: skillRevisions.title }).from(skillRevisions).where(inArray(skillRevisions.id, revIds)) : []
  const revById = new Map(revs.map((r) => [r.id, r]))
  const skillIds = [...new Set(revs.map((r) => r.skillId))]
  const skillRows = skillIds.length ? await db.select({ id: skills.id, code: skills.code, mergedIntoId: skills.mergedIntoId }).from(skills).where(inArray(skills.id, skillIds)) : []
  const mergedIds = skillRows.map((s) => s.mergedIntoId).filter((x): x is string => !!x)
  const codes = new Map(
    [...skillRows, ...(mergedIds.length ? await db.select({ id: skills.id, code: skills.code, mergedIntoId: skills.mergedIntoId }).from(skills).where(inArray(skills.id, mergedIds)) : [])].map((s) => [s.id, s]),
  )
  const prevBySkill = new Map((prev?.revisionIds ?? []).map((rid) => revById.get(rid)).filter((r): r is NonNullable<typeof r> => !!r).map((r) => [r.skillId, r]))
  const items = rel.revisionIds
    .map((rid) => revById.get(rid))
    .filter((r): r is NonNullable<typeof r> => !!r)
    .map((r) => {
      const before = prevBySkill.get(r.skillId)
      const change = !prev || !before ? ('new' as const) : before.id === r.id ? ('unchanged' as const) : ('updated' as const)
      return { skillId: r.skillId, code: codes.get(r.skillId)?.code ?? '', title: r.title, seq: r.seq, change: prev ? change : ('new' as const), previousSeq: before?.seq ?? null }
    })
    .sort((a, b) => a.code.localeCompare(b.code))
  const inNow = new Set(items.map((i) => i.skillId))
  const obsolete = [...prevBySkill.values()]
    .filter((r) => !inNow.has(r.skillId))
    .map((r) => {
      const s = codes.get(r.skillId)
      return { skillId: r.skillId, code: s?.code ?? '', title: r.title, previousSeq: r.seq, mergedInto: s?.mergedIntoId ? (codes.get(s.mergedIntoId)?.code ?? null) : null }
    })
    .sort((a, b) => a.code.localeCompare(b.code))
  const [cyc, prevCyc] = await Promise.all([
    db.select({ label: hrCycles.label }).from(hrCycles).where(eq(hrCycles.id, rel.cycleId)),
    prev ? db.select({ label: hrCycles.label }).from(hrCycles).where(eq(hrCycles.id, prev.cycleId)) : Promise.resolve([]),
  ])
  const [by] = rel.frozenBy ? await db.select({ name: people.displayName }).from(people).where(eq(people.id, rel.frozenBy)) : []
  const n = (c: 'new' | 'updated' | 'unchanged') => items.filter((i) => i.change === c).length
  return {
    id: rel.id,
    cycleId: rel.cycleId,
    cycleLabel: cyc[0]?.label ?? '',
    frozenAt: rel.frozenAt.toISOString(),
    frozenBy: by?.name ?? null,
    count: items.length,
    previous: prev ? { id: prev.id, cycleLabel: prevCyc[0]?.label ?? '' } : null,
    items,
    obsolete,
    counts: { new: n('new'), updated: n('updated'), unchanged: n('unchanged'), obsolete: obsolete.length },
  }
}

export async function listReleases(db: Db | Tx): Promise<SkillReleaseInfo[]> {
  const rows = await db.select({ id: skillReleases.id }).from(skillReleases).orderBy(desc(skillReleases.frozenAt))
  const out: SkillReleaseInfo[] = []
  for (const r of rows) {
    const { items: _i, obsolete: _o, counts: _c, ...info } = await releaseDetail(db, r.id)
    out.push(info)
  }
  return out
}

// ---- calendar and reminders (§8) ----

/** Phase rows of the live timelines (published or active cycles, their latest revision). */
async function livePhases(db: Db | Tx, where?: ReturnType<typeof and>) {
  return db
    .select({ cycleId: hrCycles.id, label: hrCycles.label, phase: hrCyclePhases.phase, opensOn: hrCyclePhases.opensOn, closesOn: hrCyclePhases.closesOn })
    .from(hrCyclePhases)
    .innerJoin(hrCycles, and(eq(hrCycles.id, hrCyclePhases.cycleId), eq(hrCycles.timelineRevision, hrCyclePhases.revision)))
    .where(and(inArray(hrCycles.state, LIVE), where))
}

/**
 * Cycle phases on one's own calendar: the day a phase opens and the day it closes, for everyone in the directory
 * (a staff record or an HR grant) while the module is on. Nothing for anyone else, and never on project calendars.
 */
export async function hrCalendarEvents(db: Db | Tx, me: Me, from: string, to: string): Promise<CalendarEvent[]> {
  if (!me.isStaff) return []
  const a = await hrAccess(db, me)
  // A staff record that is still active (people who left keep their record, linked), or an HR role (L2).
  if (!a.module || (!(a.profile && a.profile.employment === 'active') && !a.hrReader)) return []
  const rows = await livePhases(db, or(and(gte(hrCyclePhases.opensOn, from), lte(hrCyclePhases.opensOn, to)), and(gte(hrCyclePhases.closesOn, from), lte(hrCyclePhases.closesOn, to))))
  const out: CalendarEvent[] = []
  for (const r of rows) {
    const edges: ('opens' | 'closes')[] = r.opensOn === r.closesOn ? ['opens'] : ['opens', 'closes']
    for (const edge of edges) {
      const day = edge === 'opens' ? r.opensOn : r.closesOn
      if (day < from || day > to) continue
      out.push({
        key: `hr_deadline:${r.cycleId}:${r.phase}:${edge}`,
        kind: 'hr_deadline',
        title: `${edge === 'opens' ? 'เปิด' : 'ปิด'}${PHASE_TH[r.phase as CyclePhaseKind]} · ${r.label}`,
        start: day,
        end: null,
        allDay: true,
        link: `/staff/cycles?id=${r.cycleId}`,
        projectId: null,
        projectName: null,
        response: null,
        state: null,
        busy: false,
        away: null,
        titleEn: null,
        personal: null,
        hr: { cycleId: r.cycleId, cycleLabel: r.label, phase: r.phase, edge },
      })
    }
  }
  return out
}

/** Phases whose work is the supervisors' (and HR admins'); the others concern every staff member. */
const SUPERVISOR_PHASES: CyclePhaseKind[] = ['skill_revision', 'supervisor_planning', 'supervisor_review']
const HR_PHASES: CyclePhaseKind[] = ['committee_review']
/** Days before a phase closes that the "closing soon" reminder goes out. */
export const CLOSING_SOON_DAYS = 3

/**
 * The daily HR deadline reminders (§8, `hr_deadline`): a phase opening today, closing in three days, closing today.
 * Supervisors' phases go to supervisors (who lead someone today) and HR admins, the committee's to HR admins (the
 * committee arrives in phase 3), the rest to every linked active staff member. Once per person, phase, edge and
 * date (dedupe keys). Returns how many notifications were new.
 */
export async function hrDeadlineReminders(deps: Pick<AppDeps, 'db' | 'bus' | 'jobs' | 'config'>, at: Date = new Date()): Promise<number> {
  if (!(await staffModuleOn(deps.db))) return 0
  const day = bangkokDate(at)
  const soon = addDays(day, CLOSING_SOON_DAYS)
  const due = (await livePhases(deps.db, or(eq(hrCyclePhases.opensOn, day), eq(hrCyclePhases.closesOn, day), eq(hrCyclePhases.closesOn, soon)))).flatMap((r) => {
    const out: { r: typeof r; edge: 'open' | 'soon' | 'close' }[] = []
    if (r.opensOn === day) out.push({ r, edge: 'open' })
    if (r.closesOn === soon && r.opensOn !== r.closesOn) out.push({ r, edge: 'soon' })
    if (r.closesOn === day && r.opensOn !== r.closesOn) out.push({ r, edge: 'close' })
    return out
  })
  if (!due.length) return 0

  const linked = await deps.db
    .select({ staffId: staffProfiles.id, personId: staffProfiles.personId })
    .from(staffProfiles)
    .where(and(eq(staffProfiles.employment, 'active'), isNotNull(staffProfiles.personId)))
  const leading = new Set(
    (
      await deps.db
        .selectDistinct({ supervisorId: reportingLines.supervisorId })
        .from(reportingLines)
        .where(and(isNull(reportingLines.revokedAt), lte(reportingLines.validFrom, day), or(isNull(reportingLines.validTo), gte(reportingLines.validTo, day))))
    ).map((r) => r.supervisorId),
  )
  const hrAdmins = (await deps.db.select({ personId: hrGrants.personId }).from(hrGrants).where(and(eq(hrGrants.grant, 'hr_admin'), isNull(hrGrants.revokedAt)))).map((r) => r.personId)
  const everyone = [...new Set([...linked.map((l) => l.personId!), ...hrAdmins])]
  const supervisors = [...new Set([...linked.filter((l) => leading.has(l.staffId)).map((l) => l.personId!), ...hrAdmins])]
  const audience = (phase: CyclePhaseKind) => (SUPERVISOR_PHASES.includes(phase) ? supervisors : HR_PHASES.includes(phase) ? hrAdmins : everyone)

  let sent = 0
  await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    for (const { r, edge } of due) {
      const phase = r.phase as CyclePhaseKind
      const name = PHASE_TH[phase]
      const title = edge === 'open' ? `เปิดช่วง${name}แล้ว` : edge === 'soon' ? `อีก ${CLOSING_SOON_DAYS} วันปิดช่วง${name}` : `วันนี้วันสุดท้ายของช่วง${name}`
      const body = edge === 'open' ? `${r.label} ถึง ${r.closesOn}` : `${r.label} ปิดวันที่ ${r.closesOn}`
      for (const personId of audience(phase)) {
        const before = ctx.emitted.length
        await notify(ctx, { personId, kind: 'hr_deadline', title, body, link: `/staff/cycles?id=${r.cycleId}`, dedupeKey: `hr-deadline:${r.cycleId}:${phase}:${edge}:${day}:${personId}` })
        if (ctx.emitted.length > before) sent++
      }
    }
  })
  return sent
}

