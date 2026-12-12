import type {
  CertPolicyRules,
  Coverage,
  EvidenceAiBlock,
  EvidenceAiResult,
  EvidenceAnalysis,
  EvidenceFields,
  EvidenceFromYoda,
  EvidenceItem,
  EvidenceLinkInput,
  EvidencePatch,
  EvidenceRemove,
  MyPortfolio,
  Portfolio,
  PortfolioCutoff,
  PortfolioOpen,
  PortfolioSettings,
  PortfolioSummary,
  YodaRef,
  YodaRefKind,
  YodaWorkOption,
} from '@yoda/shared'
import { createHash, randomUUID } from 'node:crypto'
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, sql } from 'drizzle-orm'
import type { AppDeps } from '../app.js'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import { sanitizeFileName } from '../attachments/service.js'
import type { Db, Tx } from '../db/client.js'
import {
  assessmentApplications,
  careerTracks,
  certPolicies,
  competencies,
  departmentSettings,
  evidenceAnalyses,
  evidenceFiles,
  evidenceItems,
  evidenceLinks,
  hrAudit,
  hrCyclePhases,
  hrCycles,
  knowledgeEntries,
  mergeRequests,
  people,
  portfolios,
  projectRepos,
  projects,
  rubricCriteria,
  rubricThresholds,
  staffProfiles,
  trackRequirements,
  workItems,
} from '../db/schema.js'
import { runWork, type WorkDeps } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'
import { fiscalYearEnd, fiscalYearOf } from './certification.js'
import { hashOf, hrAiBlock, requireHrAi } from './competency.js'
import { coverageOf, gapsOf, isStale, type CriterionRow, type PlanSkill, type ReqRow, type ThresholdRow } from './coverage.js'
import { buildInput, checkOutput, EVIDENCE_PROMPT, EVIDENCE_SYSTEM, EvidenceOutput, looksLikeInjection, looksPersonal, type Target } from './evidence-ai.js'
import { orBusy } from '../extract/busy.js'
import { refusalOf } from '../extract/sandbox.js'
import { bangkokDate } from '../status/health.js'
import { EVIDENCE_TYPES, extractEvidence, unreadablePages } from './evidence-extract.js'
import { cycleRow, goalsOf, latestExpectations, planCycles, planOf, planSkillRows } from './planning.js'
import { audit, auditReads, notifyHrAdmins, supervisorOn, teamOf, today, versionConflict, type HrAccess } from './service.js'

/**
 * บุคลากรและสมรรถนะ, phase 4 (proposal §6.4, §7.1, §8, §9): portfolios and evidence.
 *
 * Who may do what (§7.1): the person reads and writes their own portfolio until the cut-off (the last day of the
 * cycle's portfolio phase); their supervisor today reads it (not logged per view, §7.2); HR readers read every one,
 * audited; nobody else sees it (404), a Yoda admin without an HR grant included. The committee arrives with phase 5.
 *
 * Rules are data (D10): what the target level needs and when a criterion is covered come from the cycle's rubric
 * version, how old evidence may be from its certification policy (coverage.ts). The AI only suggests links and flags
 * (D12, evidence-ai.ts); the person confirms every link.
 */

type PortfolioRow = typeof portfolios.$inferSelect
type ItemRow = typeof evidenceItems.$inferSelect
type FileRow = typeof evidenceFiles.$inferSelect
type AnalysisRow = typeof evidenceAnalyses.$inferSelect
type CycleRow = typeof hrCycles.$inferSelect
type ProfileRow = typeof staffProfiles.$inferSelect

const LIVE_CYCLE = ['published', 'active']
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000)

// ---- the cut-off and the rules ----

/** The cycle's portfolio phase end (latest timeline) and whether evidence may still change. */
export async function cutoffOf(db: Db | Tx, cycle: CycleRow): Promise<PortfolioCutoff> {
  const [p] = await db
    .select({ closesOn: hrCyclePhases.closesOn })
    .from(hrCyclePhases)
    .where(and(eq(hrCyclePhases.cycleId, cycle.id), eq(hrCyclePhases.revision, cycle.timelineRevision), eq(hrCyclePhases.phase, 'portfolio')))
  const closesOn = p?.closesOn ?? null
  const now = today()
  return {
    closesOn,
    daysLeft: closesOn ? Math.max(0, daysBetween(now, closesOn)) : null,
    open: LIVE_CYCLE.includes(cycle.state) && (!closesOn || now <= closesOn),
  }
}

export async function policyOf(db: Db | Tx, cycle: CycleRow): Promise<CertPolicyRules | null> {
  const q = db.select({ rules: certPolicies.rules }).from(certPolicies)
  const [p] = cycle.policyId ? await q.where(eq(certPolicies.id, cycle.policyId)) : await q.orderBy(desc(certPolicies.version)).limit(1)
  return p?.rules ?? null
}

export type Rules = { reqs: ReqRow[]; criteria: CriterionRow[]; thresholds: ThresholdRow[]; skills: PlanSkill[] }

/**
 * What a portfolio is measured against: the competencies the track needs at the target career level (required level
 * above 0) in the cycle's rubric version, their criteria and thresholds, and the skills the person's supervisor chose
 * for the track in the approved team plan. No rubric version: nothing to cover yet.
 */
async function rulesFor(db: Db | Tx, cycle: CycleRow, p: PortfolioRow): Promise<Rules> {
  const supervisorId = await supervisorOn(db, p.staffId, today())
  const plan = supervisorId ? await planOf(db, cycle.id, supervisorId) : null
  const slots = plan?.state === 'approved' ? await planSkillRows(db, plan.id) : []
  const skills = [...new Map(slots.filter((s) => s.trackId === p.trackId && s.state === 'approved').map((s) => [s.ref.skillId, { skillId: s.ref.skillId, title: s.ref.title, competencyCode: s.competencyCode ?? '' }])).values()]
  return { ...(await rubricRules(db, cycle, p.trackId, p.targetLevel)), skills }
}

/** The rubric part of the rules: the track's requirements at a career level, their criteria and thresholds. */
export async function rubricRules(db: Db | Tx, cycle: CycleRow, trackId: string, targetLevel: number): Promise<Omit<Rules, 'skills'>> {
  if (!cycle.rubricVersionId) return { reqs: [], criteria: [], thresholds: [] }
  const reqs = (
    await db
      .select({ competencyId: competencies.id, code: competencies.code, title: competencies.titleTh, requiredLevel: trackRequirements.requiredLevel })
      .from(trackRequirements)
      .innerJoin(competencies, eq(competencies.id, trackRequirements.competencyId))
      .where(and(eq(trackRequirements.rubricVersionId, cycle.rubricVersionId), eq(trackRequirements.trackId, trackId), eq(trackRequirements.careerLevel, targetLevel)))
      .orderBy(asc(competencies.code))
  ).filter((r) => r.requiredLevel > 0)
  const compIds = reqs.map((r) => r.competencyId)
  if (!compIds.length) return { reqs, criteria: [], thresholds: [] }
  const [criteria, thresholds] = await Promise.all([
    db.select().from(rubricCriteria).where(and(eq(rubricCriteria.rubricVersionId, cycle.rubricVersionId), inArray(rubricCriteria.competencyId, compIds))),
    db.select().from(rubricThresholds).where(and(eq(rubricThresholds.rubricVersionId, cycle.rubricVersionId), inArray(rubricThresholds.competencyId, compIds))),
  ])
  return {
    reqs,
    criteria: criteria.map((c) => ({ id: c.id, competencyId: c.competencyId, variant: c.variant, level: c.level, code: c.code, title: c.title, manualReview: c.manualReview, rule: c.rule })),
    thresholds: thresholds.map((t) => ({ competencyId: t.competencyId, variant: t.variant, level: t.level, minPercent: Number(t.minPercent), operator: t.operator as '>' | '>=' })),
  }
}

/** The criteria the coverage counts and the plan's skills: the only targets a link (or the AI) may name. */
function targetsOf(rules: Rules, cov: Coverage): Target[] {
  const code = new Map(rules.reqs.map((r) => [r.competencyId, r.code]))
  const counted = new Set(cov.competencies.flatMap((c) => c.criteria.map((x) => x.id)))
  return [
    ...rules.criteria
      .filter((c) => counted.has(c.id))
      .sort((x, y) => (code.get(x.competencyId) ?? '').localeCompare(code.get(y.competencyId) ?? '') || x.code.localeCompare(y.code))
      .map((c) => ({ kind: 'criterion' as const, id: c.id, code: c.code, title: c.title, competency: code.get(c.competencyId) ?? '', level: c.level })),
    ...rules.skills.map((s) => ({ kind: 'skill' as const, id: s.skillId, code: null, title: s.title, competency: s.competencyCode, level: null })),
  ]
}

// ---- access ----

/** A supervisor returned the application (phase 5): the person may change the portfolio until `reopened_until`. */
export const reopened = (p: { reopenedUntil: string | null; state: string }): boolean => p.state === 'open' && !!p.reopenedUntil && today() <= p.reopenedUntil

type Role = 'own' | 'lead' | 'hr'

/** §7.1: the person, their supervisor today, or an HR reader; anyone else gets 404. */
async function roleFor(db: Db | Tx, a: HrAccess, staffId: string): Promise<Role> {
  if (a.profile?.id === staffId) return 'own'
  if (a.profile && (await supervisorOn(db, staffId, today())) === a.profile.id) return 'lead'
  if (a.hrReader) return 'hr'
  throw notFound()
}

async function portfolioRow(db: Db | Tx, id: string, lock = false): Promise<PortfolioRow> {
  const q = db.select().from(portfolios).where(eq(portfolios.id, id))
  const [p] = lock ? await q.for('update') : await q
  if (!p) throw notFound()
  return p
}

/** The caller's own open portfolio before the cut-off, locked: the only one evidence may be added to or changed in. */
async function writable(tx: Tx, a: HrAccess, portfolioId: string): Promise<{ p: PortfolioRow; cycle: CycleRow }> {
  const p = await portfolioRow(tx, portfolioId, true)
  const role = await roleFor(tx, a, p.staffId)
  if (role !== 'own') throw forbidden()
  if (p.state !== 'open') throw invalidState('portfolio_closed')
  const cycle = await cycleRow(tx, p.cycleId)
  if (!(await cutoffOf(tx, cycle)).open && !reopened(p)) throw invalidState('cutoff_passed')
  return { p, cycle }
}

async function itemFor(tx: Tx, a: HrAccess, id: string): Promise<{ item: ItemRow; p: PortfolioRow; cycle: CycleRow }> {
  const [item] = await tx.select().from(evidenceItems).where(eq(evidenceItems.id, id)).for('update')
  if (!item || item.removedAt) throw notFound()
  const { p, cycle } = await writable(tx, a, item.portfolioId)
  return { item, p, cycle }
}

// ---- Yoda work as evidence (§8) ----

/** A merge request counts as the person's when the host's author is unknown or is them (security review P7). */
const authoredBy = (login: string | null, username: string) => !login || login.toLowerCase() === username.toLowerCase()

type ResolvedRef = { title: string; text: string; projectId: string | null; projectName: string | null; date: string; author: string | null; noAi: boolean }

/**
 * A piece of the person's own Yoda work: a work item they own that is done, a merged MR of one (written by them when
 * the host told us its author), a confirmed knowledge entry or decision record they wrote; in a project they can
 * still see. Null when it is none of those. `mine = false` reads the item whatever it is (its title, project, flags).
 */
async function resolveRef(db: Db | Tx, a: HrAccess, kind: YodaRefKind, id: string, mine = true): Promise<ResolvedRef | null> {
  const meId = a.me.id
  let r: ResolvedRef | null = null
  if (kind === 'work_item') {
    const [w] = await db
      .select({ w: workItems, projectName: projects.name, projectNoAi: projects.noAi })
      .from(workItems)
      .innerJoin(projects, eq(projects.id, workItems.projectId))
      .where(eq(workItems.id, id))
    if (w && (!mine || (w.w.ownerId === meId && w.w.state === 'done'))) {
      r = { title: w.w.title, text: `${w.w.title}\n${w.w.description}`, projectId: w.w.projectId, projectName: w.projectName, date: w.w.updatedAt.toISOString().slice(0, 10), author: null, noAi: w.projectNoAi }
    }
  } else if (kind === 'merge_request') {
    const [m] = await db
      .select({ m: mergeRequests, ownerId: workItems.ownerId, projectId: projects.id, projectName: projects.name, projectNoAi: projects.noAi })
      .from(mergeRequests)
      .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
      .innerJoin(projects, eq(projects.id, projectRepos.projectId))
      .leftJoin(workItems, eq(workItems.id, mergeRequests.workItemId))
      .where(eq(mergeRequests.id, id))
    if (m && (!mine || (m.m.state === 'merged' && m.ownerId === meId && authoredBy(m.m.authorLogin, a.me.username)))) {
      r = { title: `MR !${m.m.mrIid}: ${m.m.title}`, text: m.m.title, projectId: m.projectId, projectName: m.projectName, date: m.m.updatedAt.toISOString().slice(0, 10), author: m.m.authorLogin, noAi: m.projectNoAi }
    }
  } else {
    const [k] = await db
      .select({ k: knowledgeEntries, projectName: projects.name, projectNoAi: projects.noAi })
      .from(knowledgeEntries)
      .leftJoin(projects, eq(projects.id, knowledgeEntries.projectId))
      .where(eq(knowledgeEntries.id, id))
    const isDecision = !!k?.k.decisionState
    if (k && (kind === 'decision') === isDecision && (!mine || (k.k.createdBy === meId && k.k.status === 'confirmed'))) {
      r = { title: k.k.title, text: `${k.k.title}\n${k.k.body}`, projectId: k.k.projectId, projectName: k.projectName, date: k.k.createdAt.toISOString().slice(0, 10), author: null, noAi: k.k.noAi || !!k.projectNoAi }
    }
  }
  if (r && mine && r.projectId && !(await canSeeProject(db, a.me, r.projectId))) return null
  return r
}

/** The person's own Yoda work they may add (most recent first, 30 of each kind). */
export async function yodaWorkOptions(db: Db, a: HrAccess, portfolioId: string): Promise<YodaWorkOption[]> {
  const p = await portfolioRow(db, portfolioId)
  if ((await roleFor(db, a, p.staffId)) !== 'own') throw forbidden()
  const meId = a.me.id
  const [items, mrs, entries, added] = await Promise.all([
    db
      .select({ id: workItems.id, title: workItems.title, projectId: projects.id, projectName: projects.name, date: workItems.updatedAt, noAi: projects.noAi })
      .from(workItems)
      .innerJoin(projects, eq(projects.id, workItems.projectId))
      .where(and(eq(workItems.ownerId, meId), eq(workItems.state, 'done')))
      .orderBy(desc(workItems.updatedAt))
      .limit(30),
    db
      .select({ id: mergeRequests.id, iid: mergeRequests.mrIid, title: mergeRequests.title, author: mergeRequests.authorLogin, projectId: projects.id, projectName: projects.name, date: mergeRequests.updatedAt, noAi: projects.noAi })
      .from(mergeRequests)
      .innerJoin(workItems, eq(workItems.id, mergeRequests.workItemId))
      .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
      .innerJoin(projects, eq(projects.id, projectRepos.projectId))
      .where(and(eq(workItems.ownerId, meId), eq(mergeRequests.state, 'merged')))
      .orderBy(desc(mergeRequests.updatedAt))
      .limit(30),
    db
      .select({ id: knowledgeEntries.id, title: knowledgeEntries.title, decision: knowledgeEntries.decisionState, projectId: knowledgeEntries.projectId, projectName: projects.name, date: knowledgeEntries.createdAt, noAi: knowledgeEntries.noAi, projectNoAi: projects.noAi })
      .from(knowledgeEntries)
      .leftJoin(projects, eq(projects.id, knowledgeEntries.projectId))
      .where(and(eq(knowledgeEntries.createdBy, meId), eq(knowledgeEntries.status, 'confirmed')))
      .orderBy(desc(knowledgeEntries.createdAt))
      .limit(60),
    db.select({ id: evidenceItems.yodaId }).from(evidenceItems).where(and(eq(evidenceItems.portfolioId, p.id), isNull(evidenceItems.removedAt), isNotNull(evidenceItems.yodaId))),
  ])
  const have = new Set(added.map((x) => x.id))
  const seen = new Map<string, boolean>()
  const visible = async (projectId: string | null) => {
    if (!projectId) return true
    if (!seen.has(projectId)) seen.set(projectId, await canSeeProject(db, a.me, projectId))
    return seen.get(projectId)!
  }
  const out: YodaWorkOption[] = []
  for (const w of items) if (await visible(w.projectId)) out.push({ kind: 'work_item', id: w.id, title: w.title, projectName: w.projectName, date: w.date.toISOString().slice(0, 10), author: null, noAi: w.noAi, added: have.has(w.id) })
  for (const m of mrs) if (authoredBy(m.author, a.me.username) && (await visible(m.projectId))) out.push({ kind: 'merge_request', id: m.id, title: `MR !${m.iid}: ${m.title}`, projectName: m.projectName, date: m.date.toISOString().slice(0, 10), author: m.author, noAi: m.noAi, added: have.has(m.id) })
  for (const k of entries) {
    if (!(await visible(k.projectId))) continue
    out.push({ kind: k.decision ? 'decision' : 'knowledge', id: k.id, title: k.title, projectName: k.projectName ?? '', date: k.date.toISOString().slice(0, 10), author: null, noAi: k.noAi || !!k.projectNoAi, added: have.has(k.id) })
  }
  return out
}

// ---- reading ----

/**
 * `withhold`: Yoda work whose project the reader cannot see (review of 1.76.0, P2 and L3): only counts, the
 * suggestions' codes and confidence; nothing the AI read or wrote about the work (type, facts, reasons, pages, missing).
 */
function analysisOut(r: AnalysisRow, withhold = false): EvidenceAnalysis {
  return {
    id: r.id,
    state: r.state as EvidenceAnalysis['state'],
    contentHash: r.contentHash,
    documentType: withhold ? '' : r.documentType,
    pageCount: r.pageCount,
    unreadablePages: withhold ? [] : r.unreadablePages,
    facts: withhold ? [] : r.facts,
    suggestions: withhold ? r.suggestions.map((x) => ({ ...x, page: null, reason: '' })) : r.suggestions,
    missing: withhold ? [] : r.missing,
    flags: r.flags,
    model: r.model,
    createdAt: r.createdAt.toISOString(),
    withheld: withhold,
    factCount: r.facts.length,
    missingCount: r.missing.length,
  }
}

type Built = { portfolio: Portfolio; rules: Rules; items: ItemRow[]; files: Map<string, FileRow> }

/** Everything a reader sees of one portfolio (the caller's role already checked). */
async function build(deps: Pick<AppDeps, 'db'> & Partial<AppDeps>, a: HrAccess, p: PortfolioRow, role: Role): Promise<Built> {
  const db = deps.db
  const [cycle] = await db.select().from(hrCycles).where(eq(hrCycles.id, p.cycleId))
  const [track] = await db.select().from(careerTracks).where(eq(careerTracks.id, p.trackId))
  const [cutoff, policy, rules, items] = await Promise.all([
    cutoffOf(db, cycle!),
    policyOf(db, cycle!),
    rulesFor(db, cycle!, p),
    db.select().from(evidenceItems).where(and(eq(evidenceItems.portfolioId, p.id), isNull(evidenceItems.removedAt))).orderBy(desc(evidenceItems.workDate), desc(evidenceItems.createdAt)),
  ])
  const ids = items.map((i) => i.id)
  const fileIds = items.map((i) => i.fileId).filter((x): x is string => !!x)
  const [files, analyses, links] = await Promise.all([
    fileIds.length ? db.select().from(evidenceFiles).where(inArray(evidenceFiles.id, fileIds)) : [],
    ids.length ? db.select().from(evidenceAnalyses).where(inArray(evidenceAnalyses.evidenceId, ids)).orderBy(asc(evidenceAnalyses.createdAt)) : [],
    ids.length
      ? db
          .select({ l: evidenceLinks, criterionCode: rubricCriteria.code, criterionTitle: rubricCriteria.title, competencyCode: competencies.code })
          .from(evidenceLinks)
          .innerJoin(competencies, eq(competencies.id, evidenceLinks.competencyId))
          .leftJoin(rubricCriteria, eq(rubricCriteria.id, evidenceLinks.criterionId))
          .where(inArray(evidenceLinks.evidenceId, ids))
          .orderBy(asc(evidenceLinks.confirmedAt))
      : [],
  ])
  const fileById = new Map(files.map((f) => [f.id, f]))
  // The latest reading of each item's current content.
  const latest = new Map<string, AnalysisRow>()
  for (const r of analyses) {
    const item = items.find((i) => i.id === r.evidenceId)
    if (item && r.contentHash === item.contentHash) latest.set(r.evidenceId, r)
  }
  const skillTitle = new Map(rules.skills.map((s) => [s.skillId, s.title]))
  const now = today()
  const stale = new Map(items.map((i) => [i.id, isStale(i, { today: now, cutoff: cutoff.closesOn, maxAgeMonths: policy?.evidenceMaxAgeMonths })]))
  const counted = new Set(items.filter((i) => !stale.get(i.id)).map((i) => i.id))
  const cov = coverageOf({ ...rules, links: links.map((x) => x.l), counted })
  const staleCount = items.filter((i) => stale.get(i.id)).length
  const coverage: Coverage = { rubricVersionId: cycle!.rubricVersionId, ...cov, staleCount, gaps: gapsOf(cov, staleCount) }
  const hrBlock = role === 'own' && deps.ai ? await hrAiBlock(deps as AppDeps) : null
  // Yoda work is shown as it is now, and only to a reader who can see its project (security review P2): anyone else
  // gets the evidence's own title, and no excerpts of the AI's reading of it.
  const refs = new Map<string, ResolvedRef | null>()
  const seen = new Map<string, boolean>()
  const canSee = async (projectId: string | null) => {
    if (!projectId) return true
    if (!seen.has(projectId)) seen.set(projectId, await canSeeProject(db, a.me, projectId))
    return seen.get(projectId)!
  }
  const shown = new Map<string, boolean>()
  for (const i of items) {
    if (!i.yodaKind || !i.yodaId) continue
    const ref = await resolveRef(db, a, i.yodaKind as YodaRefKind, i.yodaId, false)
    refs.set(i.id, ref)
    shown.set(i.id, !!ref && (await canSee(ref.projectId)))
  }
  const evidence: EvidenceItem[] = items.map((i) => {
    const f = i.fileId ? fileById.get(i.fileId) : undefined
    const ref = refs.get(i.id)
    const see = shown.get(i.id) ?? true
    const yodaRef: YodaRef | null =
      i.yodaKind && i.yodaId
        ? { kind: i.yodaKind as YodaRefKind, id: i.yodaId, title: see ? (ref?.title ?? null) : null, projectName: see ? (ref?.projectName ?? null) : null, date: see ? (ref?.date ?? null) : null, author: see ? (ref?.author ?? null) : null, noAi: ref?.noAi ?? true }
        : null
    const reading = latest.get(i.id)
    const aiBlock: EvidenceAiBlock | null = i.purgedAt
      ? 'removed'
      : i.noAi
        ? 'file_no_ai'
        : p.noAi
          ? 'portfolio_no_ai'
          : yodaRef?.noAi
            ? 'project_no_ai'
            : f && f.pageTexts && unreadablePages(f.pageTexts).length === f.pageCount
              ? 'not_readable'
              : null
    return {
      id: i.id,
      portfolioId: i.portfolioId,
      title: i.title,
      workDate: i.workDate,
      ownerRole: i.ownerRole as EvidenceItem['ownerRole'],
      explanation: i.explanation,
      file: f
        ? { id: f.id, fileName: f.fileName, contentType: f.contentType, sizeBytes: f.sizeBytes, pageCount: f.pageCount, unreadablePages: f.pageTexts ? unreadablePages(f.pageTexts) : [], contentHash: f.contentHash, createdAt: f.createdAt.toISOString() }
        : null,
      yodaRef,
      aiBlock,
      noAi: i.noAi,
      staleAfter: i.staleAfter,
      stale: stale.get(i.id)!,
      links: links
        .filter((x) => x.l.evidenceId === i.id)
        .map((x) => ({
          id: x.l.id,
          criterionId: x.l.criterionId,
          criterionCode: x.criterionCode,
          criterionTitle: x.criterionTitle,
          skillId: x.l.skillId,
          skillTitle: x.l.skillId ? (skillTitle.get(x.l.skillId) ?? null) : null,
          competencyCode: x.competencyCode,
          origin: x.l.origin as 'person' | 'ai',
          confirmedAt: x.l.confirmedAt.toISOString(),
        })),
      analysis: reading ? analysisOut(reading, role !== 'own' && !see) : null,
      version: i.version,
      createdAt: i.createdAt.toISOString(),
      purged: !!i.purgedAt,
    }
  })
  const canEdit = role === 'own' && p.state === 'open' && (cutoff.open || reopened(p))
  return {
    portfolio: {
      id: p.id,
      staffId: p.staffId,
      cycleId: p.cycleId,
      cycleLabel: cycle!.label,
      trackId: p.trackId,
      trackCode: track!.code,
      trackName: track!.nameTh,
      targetLevel: p.targetLevel,
      state: p.state as Portfolio['state'],
      noAi: p.noAi,
      version: p.version,
      cutoff,
      evidence,
      coverage,
      canEdit,
      aiBlock: role !== 'own' ? 'not_owner' : p.noAi ? 'portfolio_no_ai' : hrBlock ? `hr_ai_${hrBlock}` : null,
      createdAt: p.createdAt.toISOString(),
    },
    rules,
    items,
    files: fileById,
  }
}

const subjectOf = (s: ProfileRow) => ({ id: s.id, personId: s.personId, displayName: s.displayName })

/** One portfolio by id, for whoever may read it (an HR reader's read is audited). */
export async function portfolioById(deps: AppDeps, a: HrAccess, id: string): Promise<Portfolio> {
  const p = await portfolioRow(deps.db, id)
  const role = await roleFor(deps.db, a, p.staffId)
  if (role === 'hr') {
    const [s] = await deps.db.select().from(staffProfiles).where(eq(staffProfiles.id, p.staffId))
    await auditReads(deps.db, a, 'view', [subjectOf(s!)], 'portfolio')
  }
  return (await build(deps, a, p, role)).portfolio
}

/** A person's open portfolio of a cycle (null when they have not opened one), for whoever may read it. */
export async function portfolioOfStaff(deps: AppDeps, a: HrAccess, staffId: string, cycleId: string): Promise<Portfolio | null> {
  const role = await roleFor(deps.db, a, staffId)
  const [p] = await deps.db
    .select()
    .from(portfolios)
    .where(and(eq(portfolios.staffId, staffId), eq(portfolios.cycleId, cycleId), inArray(portfolios.state, ['open', 'submitted'])))
    .orderBy(asc(portfolios.state))
  if (role === 'hr') {
    const [s] = await deps.db.select().from(staffProfiles).where(eq(staffProfiles.id, staffId))
    if (s) await auditReads(deps.db, a, 'view', [subjectOf(s)], 'portfolio')
  }
  return p ? (await build(deps, a, p, role)).portfolio : null
}

/** สมรรถนะของฉัน → แฟ้มผลงาน. */
export async function myPortfolio(deps: AppDeps, a: HrAccess, cycleId?: string): Promise<MyPortfolio> {
  if (!a.profile) throw notFound()
  const db = deps.db
  const me = a.profile
  const cycles = (await planCycles(db)).map((c) => ({ id: c.id, label: c.label, state: '' }))
  const rows = cycles.length ? await db.select({ id: hrCycles.id, state: hrCycles.state }).from(hrCycles).where(inArray(hrCycles.id, cycles.map((c) => c.id))) : []
  for (const c of cycles) c.state = rows.find((r) => r.id === c.id)?.state ?? ''
  let cycle = cycleId ? cycles.find((c) => c.id === cycleId) : undefined
  if (cycleId && !cycle) throw notFound()
  if (!cycle) {
    const mine = await db.select({ cycleId: portfolios.cycleId }).from(portfolios).where(and(eq(portfolios.staffId, me.id), eq(portfolios.state, 'open')))
    cycle = cycles.find((c) => mine.some((m) => m.cycleId === c.id)) ?? cycles.find((c) => LIVE_CYCLE.includes(c.state)) ?? cycles[0]
  }
  const none: PortfolioCutoff = { closesOn: null, daysLeft: null, open: false }
  if (!cycle) return { cycles, cycleId: null, portfolio: null, closed: [], suggested: null, cutoff: none }
  const full = await cycleRow(db, cycle.id)
  const all = await db
    .select({ p: portfolios, trackCode: careerTracks.code })
    .from(portfolios)
    .innerJoin(careerTracks, eq(careerTracks.id, portfolios.trackId))
    .where(and(eq(portfolios.staffId, me.id), eq(portfolios.cycleId, cycle.id)))
    .orderBy(desc(portfolios.createdAt))
  // Submitted (phase 5) shows as it was handed in, read-only.
  const open = all.find((x) => x.p.state === 'open') ?? all.find((x) => x.p.state === 'submitted')
  // What to open with: the supervisor's expectation once their plan is approved, else my own goal.
  let suggested: MyPortfolio['suggested'] = null
  const supervisorId = await supervisorOn(db, me.id, today())
  const plan = supervisorId ? await planOf(db, cycle.id, supervisorId) : null
  const exp = plan?.state === 'approved' ? (await latestExpectations(db, cycle.id, [me.id])).get(me.id) : undefined
  if (exp) suggested = { trackId: exp.trackId, targetLevel: exp.expectedLevel, from: 'expectation' }
  else {
    const goal = (await goalsOf(db, cycle.id, [me.id])).get(me.id)
    if (goal) suggested = { trackId: goal.trackId, targetLevel: goal.targetLevel, from: 'goal' }
  }
  return {
    cycles,
    cycleId: cycle.id,
    portfolio: open ? (await build(deps, a, open.p, 'own')).portfolio : null,
    closed: all.filter((x) => x.p.state === 'closed').map((x) => ({ id: x.p.id, trackCode: x.trackCode, targetLevel: x.p.targetLevel, closedAt: x.p.closedAt?.toISOString() ?? null })),
    suggested,
    cutoff: await cutoffOf(db, full),
  }
}

/**
 * Portfolios of a cycle with counts only: an HR reader sees every active staff record (a read of their data,
 * recorded), a supervisor their team today (not recorded, §7.2); anyone else 403.
 */
export async function portfolioSummaries(deps: AppDeps, a: HrAccess, cycleId: string): Promise<PortfolioSummary[]> {
  const db = deps.db
  let staff: ProfileRow[]
  if (a.hrReader) {
    staff = await db.select().from(staffProfiles).where(eq(staffProfiles.employment, 'active')).orderBy(asc(staffProfiles.displayName))
  } else if (a.profile) {
    const team = await teamOf(db, a.profile.id)
    if (!team.length) throw forbidden()
    staff = await db.select().from(staffProfiles).where(inArray(staffProfiles.id, team.map((t) => t.staffId))).orderBy(asc(staffProfiles.displayName))
  } else throw forbidden()
  if (!staff.length) return []
  // Counts in bulk (security review P4): one query per table for the whole list, the rubric's rules once per track
  // and level; the plan's skills do not count in the criteria, so they are not read here.
  const cycle = await cycleRow(db, cycleId)
  const open = await db
    .select({ p: portfolios, trackCode: careerTracks.code })
    .from(portfolios)
    .innerJoin(careerTracks, eq(careerTracks.id, portfolios.trackId))
    .where(and(eq(portfolios.cycleId, cycleId), eq(portfolios.state, 'open'), inArray(portfolios.staffId, staff.map((s) => s.id))))
  const pids = open.map((x) => x.p.id)
  const [cutoff, policy, items] = await Promise.all([
    cutoffOf(db, cycle),
    policyOf(db, cycle),
    pids.length
      ? db
          .select({ id: evidenceItems.id, portfolioId: evidenceItems.portfolioId, workDate: evidenceItems.workDate, staleAfter: evidenceItems.staleAfter })
          .from(evidenceItems)
          .where(and(inArray(evidenceItems.portfolioId, pids), isNull(evidenceItems.removedAt)))
      : [],
  ])
  const links = items.length
    ? await db
        .selectDistinct({ evidenceId: evidenceLinks.evidenceId, criterionId: evidenceLinks.criterionId })
        .from(evidenceLinks)
        .where(and(inArray(evidenceLinks.evidenceId, items.map((i) => i.id)), isNotNull(evidenceLinks.criterionId)))
    : []
  const rulesBy = new Map<string, Omit<Rules, 'skills'>>()
  const now = today()
  const out: PortfolioSummary[] = []
  for (const s of staff) {
    const row = open.find((x) => x.p.staffId === s.id)
    if (!row) {
      out.push({ staffId: s.id, name: s.displayName, employeeId: s.employeeId, portfolioId: null, trackCode: null, targetLevel: null, evidenceCount: 0, criteriaMet: 0, criteria: 0, staleCount: 0 })
      continue
    }
    const p = row.p
    const key = `${p.trackId}:${p.targetLevel}`
    if (!rulesBy.has(key)) rulesBy.set(key, await rubricRules(db, cycle, p.trackId, p.targetLevel))
    const mine = items.filter((i) => i.portfolioId === p.id)
    const stale = new Set(mine.filter((i) => isStale(i, { today: now, cutoff: cutoff.closesOn, maxAgeMonths: policy?.evidenceMaxAgeMonths })).map((i) => i.id))
    const ids = new Set(mine.map((i) => i.id))
    const cov = coverageOf({
      ...rulesBy.get(key)!,
      skills: [],
      links: links.filter((l) => ids.has(l.evidenceId)).map((l) => ({ evidenceId: l.evidenceId, criterionId: l.criterionId, skillId: null })),
      counted: new Set(mine.filter((i) => !stale.has(i.id)).map((i) => i.id)),
    })
    out.push({
      staffId: s.id,
      name: s.displayName,
      employeeId: s.employeeId,
      portfolioId: p.id,
      trackCode: row.trackCode,
      targetLevel: p.targetLevel,
      evidenceCount: mine.length,
      criteriaMet: cov.criteriaMet,
      criteria: cov.criteria,
      staleCount: stale.size,
    })
  }
  if (a.hrReader) await auditReads(db, a, 'view_list', staff.map(subjectOf), 'portfolio', { cycleId })
  return out
}

/** The bytes of an evidence file, for whoever may read the portfolio (an HR reader's download is recorded). */
export async function evidenceFileFor(deps: AppDeps, a: HrAccess, itemId: string): Promise<FileRow> {
  const db = deps.db
  const [item] = await db.select().from(evidenceItems).where(eq(evidenceItems.id, itemId))
  if (!item || item.removedAt || !item.fileId) throw notFound()
  const role = await roleFor(db, a, item.staffId)
  const [f] = await db.select().from(evidenceFiles).where(eq(evidenceFiles.id, item.fileId))
  if (!f || f.purgedAt) throw new HttpError(404, { error: 'not_found', reason: 'purged' })
  if (role === 'hr') {
    const [s] = await db.select().from(staffProfiles).where(eq(staffProfiles.id, item.staffId))
    await audit(db, { actorId: a.me.id, action: 'view', objectKind: 'evidence_file', objectId: item.id, subjectStaffId: s!.id, subjectPersonId: s!.personId, subjectName: s!.displayName })
  }
  return f
}

// ---- writing (the person, until the cut-off) ----

/** Opens my portfolio for a cycle, or changes its target level; another track closes the open one (kept). */
export async function openPortfolio(deps: AppDeps, a: HrAccess, body: PortfolioOpen): Promise<MyPortfolio> {
  if (!a.profile) throw notFound()
  const me = a.profile
  await runWork(deps, { id: a.me.id, kind: 'person' }, async (ctx) => {
    const tx = ctx.tx
    const cycle = await cycleRow(tx, body.cycleId)
    if (!(await cutoffOf(tx, cycle)).open) throw invalidState('cutoff_passed')
    // Submitted (phase 5): the application holds this portfolio; withdraw it first to change track or level.
    const [applied] = await tx
      .select({ id: assessmentApplications.id })
      .from(assessmentApplications)
      .where(and(eq(assessmentApplications.staffId, me.id), eq(assessmentApplications.cycleId, cycle.id), ne(assessmentApplications.state, 'withdrawn')))
    if (applied) throw invalidState('already_submitted')
    const [track] = await tx.select().from(careerTracks).where(eq(careerTracks.id, body.trackId))
    if (!track || !track.active) throw notFound()
    if (body.targetLevel > track.maxLevel) throw invalidState('above_track_max')
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`hr:portfolio:${me.id}:${cycle.id}`}))`)
    const [had] = await tx.select().from(portfolios).where(and(eq(portfolios.staffId, me.id), eq(portfolios.cycleId, cycle.id), eq(portfolios.state, 'open'))).for('update')
    const subject = { subjectStaffId: me.id, subjectPersonId: a.me.id, subjectName: me.displayName }
    if (had && had.trackId === track.id) {
      if (had.targetLevel === body.targetLevel) return
      await tx.update(portfolios).set({ targetLevel: body.targetLevel, version: sql`${portfolios.version} + 1`, updatedAt: sql`now()` }).where(eq(portfolios.id, had.id))
      await audit(tx, { actorId: a.me.id, action: 'portfolio_update', objectKind: 'portfolio', objectId: had.id, ...subject, before: { targetLevel: had.targetLevel }, after: { targetLevel: body.targetLevel } })
      return
    }
    if (had) await tx.update(portfolios).set({ state: 'closed', closedAt: new Date(), version: sql`${portfolios.version} + 1`, updatedAt: sql`now()` }).where(eq(portfolios.id, had.id))
    const [last] = await tx.select({ noAi: portfolios.noAi }).from(portfolios).where(eq(portfolios.staffId, me.id)).orderBy(desc(portfolios.createdAt)).limit(1)
    const [row] = await tx
      .insert(portfolios)
      .values({ staffId: me.id, cycleId: cycle.id, trackId: track.id, targetLevel: body.targetLevel, noAi: last?.noAi ?? false, createdBy: a.me.id })
      .returning()
    await audit(tx, { actorId: a.me.id, action: 'portfolio_open', objectKind: 'portfolio', objectId: row!.id, ...subject, before: had ? { closed: had.id } : null, after: { cycle: cycle.label, track: track.code, targetLevel: body.targetLevel } })
  })
  return myPortfolio(deps, a, body.cycleId)
}

/** "Do not use AI on my portfolio": the person's switch (any time, even after the cut-off). */
export async function setPortfolioAi(deps: AppDeps, a: HrAccess, id: string, body: PortfolioSettings): Promise<Portfolio> {
  await deps.db.transaction(async (tx) => {
    const p = await portfolioRow(tx, id, true)
    if ((await roleFor(tx, a, p.staffId)) !== 'own') throw forbidden()
    if (p.version !== body.version) throw versionConflict(p.version)
    await tx.update(portfolios).set({ noAi: body.noAi, version: sql`${portfolios.version} + 1`, updatedAt: sql`now()` }).where(eq(portfolios.id, p.id))
    await audit(tx, { actorId: a.me.id, action: 'portfolio_update', objectKind: 'portfolio', objectId: p.id, subjectStaffId: p.staffId, subjectPersonId: a.me.id, subjectName: a.profile!.displayName, before: { noAi: p.noAi }, after: { noAi: body.noAi } })
  })
  return portfolioById(deps, a, id)
}

export type Upload = { name: string; type: string; buf: Buffer }

/**
 * Adds an uploaded file as evidence: page-aware text, a hash, the bytes under `hr/evidence/<record>/` (never through
 * the project attachment routes). The bytes are stored before the rows and removed if the rows fail.
 */
export async function addFileEvidence(deps: AppDeps, a: HrAccess, portfolioId: string, file: Upload, fields: EvidenceFields): Promise<EvidenceItem> {
  if (!EVIDENCE_TYPES.has(file.type)) throw new HttpError(415, { error: 'unsupported_type' })
  // Checked before the upload is stored, and again in the transaction that writes the rows.
  const { p: target } = await deps.db.transaction((tx) => writable(tx, a, portfolioId))
  // Bytes that are not their type, or a Word file that would unpack too far, are refused and recorded (review P1).
  const refusal = await refusalOf(file.buf, file.type)
  if (refusal) {
    await audit(deps.db, { actorId: a.me.id, action: 'evidence_refused', objectKind: 'portfolio', objectId: target.id, subjectStaffId: target.staffId, subjectPersonId: a.me.id, subjectName: a.profile!.displayName, reason: refusal, after: { contentType: file.type, sizeBytes: file.buf.length, contentHash: sha256(file.buf) } })
    throw new HttpError(415, { error: 'unsupported_type', reason: refusal })
  }
  const { pages, failed } = await orBusy(() => extractEvidence(file.buf, file.type, a.me.id))
  const fileName = sanitizeFileName(file.name)
  const storageKey = `hr/evidence/${a.profile!.id}/${randomUUID()}/${fileName}`
  await deps.storage.put(storageKey, file.buf, file.type)
  try {
    const id = await deps.db.transaction(async (tx) => {
      const { p } = await writable(tx, a, portfolioId)
      const contentHash = sha256(file.buf)
      const [f] = await tx
        .insert(evidenceFiles)
        .values({ staffId: p.staffId, storageKey, fileName, contentType: file.type, sizeBytes: file.buf.length, contentHash, pageCount: pages.length, pageTexts: pages, uploadedBy: a.me.id })
        .returning()
      const [item] = await tx
        .insert(evidenceItems)
        .values({ portfolioId: p.id, staffId: p.staffId, title: fields.title, workDate: fields.workDate, ownerRole: fields.ownerRole, explanation: fields.explanation, fileId: f!.id, contentHash, staleAfter: fields.staleAfter, noAi: fields.noAi, createdBy: a.me.id })
        .returning()
      await audit(tx, { actorId: a.me.id, action: 'evidence_add', objectKind: 'evidence', objectId: item!.id, subjectStaffId: p.staffId, subjectPersonId: a.me.id, subjectName: a.profile!.displayName, after: { source: 'file', pages: pages.length, contentHash, noAi: fields.noAi, ...(failed && { extraction: failed }) } })
      return item!.id
    })
    return itemOut(deps, a, id)
  } catch (err) {
    await deps.storage.remove(storageKey).catch(() => {})
    throw err
  }
}

/** Adds a piece of my Yoda work as evidence: a link (title and date shown from the item), never a copy. */
export async function addYodaEvidence(deps: AppDeps, a: HrAccess, portfolioId: string, body: EvidenceFromYoda): Promise<EvidenceItem> {
  const id = await deps.db.transaction(async (tx) => {
    const { p } = await writable(tx, a, portfolioId)
    const ref = await resolveRef(tx, a, body.kind, body.refId)
    if (!ref) throw notFound()
    const [dup] = await tx.select({ id: evidenceItems.id }).from(evidenceItems).where(and(eq(evidenceItems.portfolioId, p.id), eq(evidenceItems.yodaId, body.refId), isNull(evidenceItems.removedAt)))
    if (dup) throw invalidState('already_added')
    const contentHash = sha256(ref.text)
    const [item] = await tx
      .insert(evidenceItems)
      .values({ portfolioId: p.id, staffId: p.staffId, title: ref.title.slice(0, 200), workDate: ref.date, ownerRole: body.ownerRole, explanation: body.explanation, yodaKind: body.kind, yodaId: body.refId, contentHash, staleAfter: body.staleAfter, createdBy: a.me.id })
      .returning()
    await audit(tx, { actorId: a.me.id, action: 'evidence_add', objectKind: 'evidence', objectId: item!.id, subjectStaffId: p.staffId, subjectPersonId: a.me.id, subjectName: a.profile!.displayName, after: { source: body.kind, noAi: ref.noAi } })
    return item!.id
  })
  return itemOut(deps, a, id)
}

export async function patchEvidence(deps: AppDeps, a: HrAccess, id: string, body: EvidencePatch): Promise<EvidenceItem> {
  await deps.db.transaction(async (tx) => {
    const { item } = await itemFor(tx, a, id)
    if (item.version !== body.version) throw versionConflict(item.version)
    const set = {
      ...(body.title !== undefined && { title: body.title }),
      ...(body.workDate !== undefined && { workDate: body.workDate }),
      ...(body.ownerRole !== undefined && { ownerRole: body.ownerRole }),
      ...(body.explanation !== undefined && { explanation: body.explanation }),
      ...(body.staleAfter !== undefined && { staleAfter: body.staleAfter }),
      ...(body.noAi !== undefined && { noAi: body.noAi }),
    }
    await tx.update(evidenceItems).set({ ...set, version: sql`${evidenceItems.version} + 1`, updatedAt: sql`now()` }).where(eq(evidenceItems.id, id))
    await audit(tx, { actorId: a.me.id, action: 'evidence_update', objectKind: 'evidence', objectId: id, subjectStaffId: item.staffId, subjectPersonId: a.me.id, subjectName: a.profile!.displayName, after: { fields: Object.keys(set) } })
  })
  return itemOut(deps, a, id)
}

/** Takes a piece of evidence out of the portfolio (kept, with its links, for the record; the file stays until retention). */
export async function removeEvidence(deps: AppDeps, a: HrAccess, id: string, body: EvidenceRemove): Promise<void> {
  await deps.db.transaction(async (tx) => {
    const { item } = await itemFor(tx, a, id)
    if (item.version !== body.version) throw versionConflict(item.version)
    await tx.update(evidenceItems).set({ removedAt: new Date(), version: sql`${evidenceItems.version} + 1`, updatedAt: sql`now()` }).where(eq(evidenceItems.id, id))
    await audit(tx, { actorId: a.me.id, action: 'evidence_remove', objectKind: 'evidence', objectId: id, subjectStaffId: item.staffId, subjectPersonId: a.me.id, subjectName: a.profile!.displayName, reason: body.reason })
  })
}

/** Links evidence to a criterion or skill of my portfolio's checklist (by hand, or accepting the AI's suggestion). */
export async function linkEvidence(deps: AppDeps, a: HrAccess, id: string, body: EvidenceLinkInput): Promise<EvidenceItem> {
  await deps.db.transaction(async (tx) => {
    const { item, p, cycle } = await itemFor(tx, a, id)
    const built = await build({ db: tx as unknown as Db }, a, p, 'own')
    const target = targetsOf(built.rules, built.portfolio.coverage).find((t) => t.id === (body.criterionId ?? body.skillId))
    if (!target || target.kind !== (body.criterionId ? 'criterion' : 'skill')) throw invalidState('not_in_checklist')
    let origin: 'person' | 'ai' = 'person'
    if (body.analysisId) {
      const [an] = await tx.select().from(evidenceAnalyses).where(and(eq(evidenceAnalyses.id, body.analysisId), eq(evidenceAnalyses.evidenceId, id)))
      if (!an || !an.suggestions.some((s) => s.id === target.id)) throw invalidState('not_suggested')
      origin = 'ai'
    }
    const competencyId = target.kind === 'criterion' ? built.rules.criteria.find((c) => c.id === target.id)!.competencyId : (await competencyIdOf(tx, target.competency))
    if (!competencyId) throw invalidState('not_in_checklist')
    const [row] = await tx
      .insert(evidenceLinks)
      .values({ evidenceId: id, criterionId: body.criterionId ?? null, skillId: body.skillId ?? null, competencyId, origin, analysisId: body.analysisId ?? null, confirmedBy: a.me.id })
      .onConflictDoNothing()
      .returning({ id: evidenceLinks.id })
    if (!row) return
    await audit(tx, { actorId: a.me.id, action: 'evidence_link', objectKind: 'evidence', objectId: id, subjectStaffId: item.staffId, subjectPersonId: a.me.id, subjectName: a.profile!.displayName, after: { target: target.kind, code: target.code ?? target.title, origin, cycle: cycle.label } })
  })
  return itemOut(deps, a, id)
}

async function competencyIdOf(tx: Tx, code: string): Promise<string | null> {
  const [c] = await tx.select({ id: competencies.id }).from(competencies).where(eq(competencies.code, code))
  return c?.id ?? null
}

export async function unlinkEvidence(deps: AppDeps, a: HrAccess, id: string, linkId: string): Promise<EvidenceItem> {
  await deps.db.transaction(async (tx) => {
    const { item } = await itemFor(tx, a, id)
    const [gone] = await tx.delete(evidenceLinks).where(and(eq(evidenceLinks.id, linkId), eq(evidenceLinks.evidenceId, id))).returning()
    if (!gone) throw notFound()
    await audit(tx, { actorId: a.me.id, action: 'evidence_unlink', objectKind: 'evidence', objectId: id, subjectStaffId: item.staffId, subjectPersonId: a.me.id, subjectName: a.profile!.displayName, before: { criterionId: gone.criterionId, skillId: gone.skillId, origin: gone.origin } })
  })
  return itemOut(deps, a, id)
}

async function itemOut(deps: AppDeps, a: HrAccess, id: string): Promise<EvidenceItem> {
  const [item] = await deps.db.select().from(evidenceItems).where(eq(evidenceItems.id, id))
  const p = await portfolioRow(deps.db, item!.portfolioId)
  const role = await roleFor(deps.db, a, p.staffId)
  return (await build(deps, a, p, role)).portfolio.evidence.find((e) => e.id === id)!
}

// ---- the AI reading (§9) ----

/**
 * Asks the HR model to read one piece of evidence (its owner only). Refused when the item, the portfolio or its
 * project is "do not send to AI" or HR AI is off or not self-hosted (409). A document with no text is recorded as
 * unreadable without a call. The same input returns the reading already made. The answer is checked (evidence-ai.ts)
 * and recorded with an `evidence_ai` receipt (model, prompt version, input hash, counts; never the text).
 */
export async function aiReadEvidence(deps: AppDeps, a: HrAccess, id: string): Promise<EvidenceAiResult> {
  const db = deps.db
  const [item] = await db.select().from(evidenceItems).where(eq(evidenceItems.id, id))
  if (!item || item.removedAt) throw notFound()
  const p = await portfolioRow(db, item.portfolioId)
  if ((await roleFor(db, a, p.staffId)) !== 'own') throw forbidden()
  if (item.purgedAt) throw invalidState('removed')
  if (item.noAi) throw invalidState('file_no_ai')
  if (p.noAi) throw invalidState('portfolio_no_ai')
  let pages: string[]
  if (item.fileId) {
    const [f] = await db.select().from(evidenceFiles).where(eq(evidenceFiles.id, item.fileId))
    pages = f?.pageTexts ?? ['']
  } else {
    // Only what the person can still see as theirs is read (security review P2).
    const ref = await resolveRef(db, a, item.yodaKind as YodaRefKind, item.yodaId!)
    if (!ref) throw invalidState('not_visible')
    if (ref.noAi) throw invalidState('project_no_ai')
    pages = [ref.text]
  }
  await requireHrAi(deps)
  const built = await build(deps, a, p, 'own')
  const [cycle] = await db.select().from(hrCycles).where(eq(hrCycles.id, p.cycleId))
  const blank = unreadablePages(pages)
  const base = { evidenceId: id, contentHash: item.contentHash, rubricVersionId: cycle!.rubricVersionId, promptVersion: EVIDENCE_PROMPT, createdBy: a.me.id, pageCount: pages.length, unreadablePages: blank }
  if (blank.length === pages.length) {
    await db.insert(evidenceAnalyses).values({ ...base, inputHash: hashOf({ unreadable: item.contentHash }), state: 'unreadable', finishedAt: new Date() })
    return { evidence: await itemOut(deps, a, id), outcome: 'unreadable' }
  }
  const [person] = a.profile!.personId ? await db.select({ name: people.displayName }).from(people).where(eq(people.id, a.profile!.personId)) : []
  const targets = targetsOf(built.rules, built.portfolio.coverage)
  const phase = await db
    .select({ opensOn: hrCyclePhases.opensOn, closesOn: hrCyclePhases.closesOn })
    .from(hrCyclePhases)
    .where(and(eq(hrCyclePhases.cycleId, cycle!.id), eq(hrCyclePhases.revision, cycle!.timelineRevision)))
  const window = { from: phase.map((x) => x.opensOn).sort()[0] ?? null, to: built.portfolio.cutoff.closesOn }
  const { prompt, keys, sentPages } = buildInput({
    pages,
    who: { name: [a.profile!.displayName, person?.name ?? ''].join(' '), employeeId: a.profile!.employeeId },
    targets,
    window,
    workDate: item.workDate,
    title: item.title,
    explanation: item.explanation,
  })
  const inputHash = hashOf({ prompt, system: EVIDENCE_SYSTEM, promptVersion: EVIDENCE_PROMPT })
  const [done] = await db
    .select()
    .from(evidenceAnalyses)
    .where(and(eq(evidenceAnalyses.evidenceId, id), eq(evidenceAnalyses.inputHash, inputHash), eq(evidenceAnalyses.state, 'proposed')))
    .limit(1)
  if (done) return { evidence: await itemOut(deps, a, id), outcome: 'cached' }
  const [row] = await db.insert(evidenceAnalyses).values({ ...base, inputHash }).returning()
  let object: EvidenceOutput
  let model: string
  try {
    ;({ object, model } = await deps.ai.generateObject({ job: 'draft', billing: { department: true }, system: EVIDENCE_SYSTEM, prompt, schema: EvidenceOutput, feature: 'hr-evidence', maxOutputTokens: 6000, noRedirect: true }))
  } catch {
    await db.update(evidenceAnalyses).set({ state: 'failed', finishedAt: new Date() }).where(eq(evidenceAnalyses.id, row!.id))
    return { evidence: await itemOut(deps, a, id), outcome: 'failed' }
  }
  const kept = checkOutput(object, sentPages, keys)
  const flags = { personalData: object.personalData || looksPersonal(pages), injectionSuspected: looksLikeInjection(pages), dropped: kept.dropped }
  const finished = await runWork(deps, { id: a.me.id, kind: 'person' }, async (ctx) => {
    // Retention may have purged the evidence while the model read it: nothing of the reading is kept (review P5).
    const [now] = await ctx.tx.select({ purgedAt: evidenceItems.purgedAt }).from(evidenceItems).where(eq(evidenceItems.id, id)).for('update')
    if (now?.purgedAt) {
      await ctx.tx.update(evidenceAnalyses).set({ state: 'failed', finishedAt: new Date() }).where(eq(evidenceAnalyses.id, row!.id))
      return false
    }
    await ctx.tx
      .update(evidenceAnalyses)
      .set({ state: 'proposed', documentType: kept.documentType, facts: kept.facts, suggestions: kept.suggestions, missing: kept.missing, flags, model, finishedAt: new Date() })
      .where(eq(evidenceAnalyses.id, row!.id))
    await ctx.tx.insert(hrAudit).values({
      actorId: a.me.id,
      action: 'evidence_ai',
      objectKind: 'evidence',
      objectId: id,
      subjectStaffId: p.staffId,
      after: { model, promptVersion: EVIDENCE_PROMPT, inputHash, outputHash: hashOf(object), facts: kept.facts.length, suggestions: kept.suggestions.length, ...flags },
    })
    return true
  })
  if (!finished) throw invalidState('removed')
  return { evidence: await itemOut(deps, a, id), outcome: 'proposed' }
}

// ---- retention (D17) and the export of my data ----

/** HR admins: fiscal years after leaving that evidence files and free text are kept. */
export async function evidenceRetentionYears(db: Db | Tx): Promise<number> {
  const [row] = await db.select({ n: departmentSettings.hrEvidenceRetentionYears }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  return row?.n ?? 2
}

export async function setEvidenceRetention(tx: Tx, a: HrAccess, years: number): Promise<void> {
  const before = await evidenceRetentionYears(tx)
  await tx.insert(departmentSettings).values({ id: 1, hrEvidenceRetentionYears: years }).onConflictDoUpdate({ target: departmentSettings.id, set: { hrEvidenceRetentionYears: years, updatedBy: a.me.id, updatedAt: sql`now()` } })
  await audit(tx, { actorId: a.me.id, action: 'module', objectKind: 'retention', before: { evidenceYears: before }, after: { evidenceYears: years } })
}

/** Retention (security review P3): a leaving date counts once recorded this long; HR admins are told this long ahead. */
export const PURGE_RULES = { leftSettledDays: 30, noticeDays: 14 }

/**
 * When the leaving date the purge relies on was recorded: the latest directory change of the record's leaving date
 * (hr_audit), if it set the date the record holds now. Null when the audit does not show it (a database edit).
 */
async function leftRecordedAt(db: Db | Tx, staffId: string, leftOn: string): Promise<Date | null> {
  const [row] = await db
    .select({ at: hrAudit.createdAt, after: sql<string | null>`${hrAudit.after}->>'leftOn'` })
    .from(hrAudit)
    .where(
      and(
        eq(hrAudit.subjectStaffId, staffId),
        eq(hrAudit.objectKind, 'staff'),
        sql`${hrAudit.after} ? 'leftOn'`,
        sql`(${hrAudit.before} is null or ${hrAudit.before}->>'leftOn' is distinct from ${hrAudit.after}->>'leftOn')`,
      ),
    )
    .orderBy(desc(hrAudit.createdAt))
    .limit(1)
  return row && row.after === leftOn ? row.at : null
}

/**
 * The daily purge (D17): for people who left more than the set number of fiscal years ago (counted from the end of the
 * fiscal year they left in), evidence files are removed from storage and their page text, the evidence's title and
 * explanation and the AI readings' text are cleared. Links, certifications and the audit stay.
 *
 * Guards (security review P3): the leaving date must have been recorded in the directory (hr_audit) at least 30 days
 * before; HR admins are told who is due at least 14 days ahead (one `evidence_purge_notice` row per person and leaving
 * date); a file is marked purged only once storage removed it (the rest is retried the next day), and an item only
 * with its file. One `evidence_purge` row per person and run that removed something. Returns how many people.
 */
export async function purgeLeaverEvidence(deps: WorkDeps & Pick<AppDeps, 'storage'>, date = today()): Promise<number> {
  const db = deps.db
  const years = await evidenceRetentionYears(db)
  const left = await db
    .select({ id: staffProfiles.id, personId: staffProfiles.personId, displayName: staffProfiles.displayName, leftOn: staffProfiles.leftOn })
    .from(staffProfiles)
    .where(and(eq(staffProfiles.employment, 'left'), isNotNull(staffProfiles.leftOn)))
  const announce: { s: (typeof left)[number]; due: string }[] = []
  let n = 0
  for (const s of left) {
    const due = addDaysIso(fiscalYearEnd(fiscalYearOf(s.leftOn!) + years), 1)
    if (addDaysIso(date, PURGE_RULES.noticeDays) < due) continue
    const [held] = await db.select({ id: evidenceFiles.id }).from(evidenceFiles).where(and(eq(evidenceFiles.staffId, s.id), isNull(evidenceFiles.purgedAt))).limit(1)
    const [text] = await db.select({ id: evidenceItems.id }).from(evidenceItems).where(and(eq(evidenceItems.staffId, s.id), isNull(evidenceItems.purgedAt))).limit(1)
    if (!held && !text) continue
    const recorded = await leftRecordedAt(db, s.id, s.leftOn!)
    if (!recorded || bangkokDate(recorded) > addDaysIso(date, -PURGE_RULES.leftSettledDays)) continue
    const [notice] = await db
      .select({ on: sql<string>`${hrAudit.after}->>'noticeOn'` })
      .from(hrAudit)
      .where(and(eq(hrAudit.subjectStaffId, s.id), eq(hrAudit.action, 'evidence_purge_notice'), sql`${hrAudit.after}->>'leftOn' = ${s.leftOn}`))
      .orderBy(asc(hrAudit.createdAt))
      .limit(1)
    if (!notice) {
      announce.push({ s, due })
      continue
    }
    if (date < due || notice.on > addDaysIso(date, -PURGE_RULES.noticeDays)) continue
    if (await purgeOne(deps, s, years)) n++
  }
  if (announce.length) {
    await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
      for (const { s, due } of announce) {
        await audit(ctx.tx, { actorId: null, action: 'evidence_purge_notice', objectKind: 'evidence', subjectStaffId: s.id, subjectPersonId: s.personId, subjectName: s.displayName, reason: `retention: left ${s.leftOn}, kept ${years} fiscal years`, after: { leftOn: s.leftOn, noticeOn: date, purgeFrom: due } })
      }
      await notifyHrAdmins(ctx, {
        kind: 'action',
        title: `หลักฐานแฟ้มผลงานของผู้พ้นสภาพ ${announce.length} คนจะถูกลบ`,
        body: `เมื่อพ้นระยะเก็บรักษา ${years} ปีงบประมาณ ไฟล์และข้อความหลักฐานของบุคคลต่อไปนี้จะถูกลบตั้งแต่วันที่ระบุ: ${announce.map((x) => `${x.s.displayName} (${x.due})`).join(', ')} ถ้าวันที่พ้นสภาพไม่ถูกต้อง ให้แก้ในทะเบียนก่อนวันนั้น`,
        link: '/staff/portfolios',
        dedupeKey: `evidence-purge-notice:${date}`,
      })
    })
  }
  return n
}

const addDaysIso = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)

async function purgeOne(deps: Pick<AppDeps, 'db' | 'storage'>, s: { id: string; personId: string | null; displayName: string; leftOn: string | null }, years: number): Promise<boolean> {
  const db = deps.db
  const files = await db.select().from(evidenceFiles).where(and(eq(evidenceFiles.staffId, s.id), isNull(evidenceFiles.purgedAt)))
  const removed: string[] = []
  for (const f of files) {
    try {
      await deps.storage.remove(f.storageKey)
      removed.push(f.id)
    } catch {
      // Kept as it is; the next run tries again.
    }
  }
  const failedFiles = new Set(files.filter((f) => !removed.includes(f.id)).map((f) => f.id))
  const items = (await db.select({ id: evidenceItems.id, fileId: evidenceItems.fileId }).from(evidenceItems).where(and(eq(evidenceItems.staffId, s.id), isNull(evidenceItems.purgedAt)))).filter(
    (i) => !i.fileId || !failedFiles.has(i.fileId),
  )
  if (!removed.length && !items.length) return false
  await db.transaction(async (tx) => {
    if (removed.length) await tx.update(evidenceFiles).set({ pageTexts: null, purgedAt: new Date() }).where(inArray(evidenceFiles.id, removed))
    const ids = items.map((i) => i.id)
    if (ids.length) {
      await tx.update(evidenceItems).set({ title: '', explanation: '', purgedAt: new Date(), updatedAt: sql`now()` }).where(inArray(evidenceItems.id, ids))
      await tx
        .update(evidenceAnalyses)
        .set({ facts: [], suggestions: [], missing: [], purgedAt: new Date() })
        .where(and(inArray(evidenceAnalyses.evidenceId, ids), isNull(evidenceAnalyses.purgedAt), ne(evidenceAnalyses.state, 'running')))
    }
    await audit(tx, { actorId: null, action: 'evidence_purge', objectKind: 'evidence', subjectStaffId: s.id, subjectPersonId: s.personId, subjectName: s.displayName, reason: `retention: left ${s.leftOn}, kept ${years} fiscal years`, after: { files: removed.length, items: ids.length, retry: failedFiles.size } })
  })
  return true
}

/** Everything of mine phase 4 keeps, for the export of my data (§7.2): the text, not the files' bytes. */
export async function myPortfolioExport(db: Db | Tx, staffId: string): Promise<Record<string, unknown>> {
  const ps = await db.select().from(portfolios).where(eq(portfolios.staffId, staffId)).orderBy(asc(portfolios.createdAt))
  const items = ps.length ? await db.select().from(evidenceItems).where(inArray(evidenceItems.portfolioId, ps.map((p) => p.id))) : []
  const ids = items.map((i) => i.id)
  const [files, links, analyses] = await Promise.all([
    items.some((i) => i.fileId) ? db.select().from(evidenceFiles).where(inArray(evidenceFiles.id, items.map((i) => i.fileId).filter((x): x is string => !!x))) : [],
    ids.length ? db.select().from(evidenceLinks).where(inArray(evidenceLinks.evidenceId, ids)) : [],
    ids.length ? db.select().from(evidenceAnalyses).where(inArray(evidenceAnalyses.evidenceId, ids)) : [],
  ])
  return {
    portfolios: ps.map((p) => ({ id: p.id, cycleId: p.cycleId, trackId: p.trackId, targetLevel: p.targetLevel, state: p.state, noAi: p.noAi, createdAt: p.createdAt.toISOString() })),
    evidence: items.map((i) => {
      const f = files.find((x) => x.id === i.fileId)
      return {
        id: i.id,
        portfolioId: i.portfolioId,
        title: i.title,
        workDate: i.workDate,
        ownerRole: i.ownerRole,
        explanation: i.explanation,
        file: f ? { fileName: f.fileName, contentType: f.contentType, sizeBytes: f.sizeBytes, sha256: f.contentHash, pages: f.pageCount } : null,
        yoda: i.yodaKind ? { kind: i.yodaKind, id: i.yodaId } : null,
        removed: !!i.removedAt,
        links: links.filter((l) => l.evidenceId === i.id).map((l) => ({ criterionId: l.criterionId, skillId: l.skillId, origin: l.origin })),
        aiReadings: analyses.filter((r) => r.evidenceId === i.id).map((r) => ({ state: r.state, documentType: r.documentType, facts: r.facts, suggestions: r.suggestions, missing: r.missing, createdAt: r.createdAt.toISOString() })),
      }
    }),
  }
}

/** Old running readings (a crash mid-call) are failed after an hour, so the evidence can be read again. */
export async function failStaleReadings(db: Db | Tx): Promise<void> {
  await db.update(evidenceAnalyses).set({ state: 'failed', finishedAt: new Date() }).where(and(eq(evidenceAnalyses.state, 'running'), lt(evidenceAnalyses.createdAt, sql`now() - interval '1 hour'`)))
}
