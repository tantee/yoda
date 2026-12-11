import {
  CUTOVER_FORMAT,
  CUTOVER_MAX_ROWS,
  CUTOVER_SECTIONS,
  CutoverCertification,
  CutoverExpectation,
  CutoverIdp,
  CutoverLegacyResult,
  CutoverPlan,
  type CutoverResult,
  type CutoverSection,
  type Me,
} from '@yoda/shared'
import { eq, inArray, sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { Tx } from '../db/client.js'
import {
  careerTracks,
  certifications,
  competencies,
  expectations,
  hrCycles,
  hrImportRuns,
  idps,
  legacyResults,
  skillRevisions,
  skills,
  staffProfiles,
  teamPlans,
  teamPlanSkills,
} from '../db/schema.js'
import { expiryFor, latestPolicy, certificationsOf, summaryOf } from './certification.js'
import { auditCommand, hashOf, priorReceipt } from './competency.js'
import { planSnapshot, planView } from './planning.js'
import { audit, type AuditInput } from './service.js'

const IMPORT_REASON = 'cut-over import'

/**
 * The cut-over import (proposal §10, D19): a generic staff bundle (`format: "yoda-staff-bundle"`, version 1) with
 * what phase 3 keeps: team plans, expectations, IDPs, certifications and exam history. It comes after the staff CSV
 * (records, units, lines: phase 1) and the catalogue JSON (competencies, tracks, rubric, policy, skills: phase 2),
 * and after the cycles it names exist in Yoda.
 *
 * - The whole file is checked first: a dry run reports what would be created, what is already there (the same
 *   `sourceRef`: a re-run adds nothing twice), conflicts (Yoda already holds something else for that person and
 *   cycle: left alone, never overwritten) and refused rows with reasons.
 * - Apply writes all or nothing, and only when no row is refused; it is one transaction and one import run.
 * - Imported certifications start unverified (an HR admin verifies them); exam history is never a certification.
 * - Imported expectations keep no actor (marked as imported). The importer is recorded as who created the imported
 *   certifications (so verifying them needs someone else: four eyes) and who approved an imported approved plan, which
 *   must pass the same completeness check as an approval in Yoda (security review of 1.75.0, M1, L1).
 * - The dry run writes everything in a savepoint and rolls it back, so the checks that need the written rows (plan
 *   completeness) report in the dry run too. Lookups are batched; a statement timeout bounds each query (L4).
 */

/** Postgres takes at most 65,535 parameters a statement: lookups and inserts go in chunks. */
const CHUNK = 500
const chunks = <T>(list: T[]): T[][] => Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK))
async function inChunks<T, R>(list: T[], fn: (part: T[]) => Promise<R[]>): Promise<R[]> {
  const out: R[] = []
  for (const part of chunks(list)) out.push(...(await fn(part)))
  return out
}
const ROLLBACK = Symbol('dry run')

type Counts = { create: number; unchanged: number; conflict: number; error: number }
const zero = (): Counts => ({ create: 0, unchanged: 0, conflict: 0, error: 0 })

type Errors = CutoverResult['errors']
type Conflicts = CutoverResult['conflicts']

function parseSection<T extends z.ZodTypeAny>(raw: unknown, schema: T, section: CutoverSection, errors: Errors): (z.infer<T> | null)[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    errors.push({ section, index: -1, code: 'not_a_list' })
    return []
  }
  return raw.map((r, index) => {
    const p = schema.safeParse(r)
    if (p.success) return p.data
    errors.push({ section, index, code: 'invalid', value: p.error.issues[0]?.path.join('.') })
    return null
  })
}

export async function importCutover(tx: Tx, me: Me, bundle: unknown, dryRun: boolean, commandId?: string): Promise<CutoverResult> {
  const counts = Object.fromEntries(CUTOVER_SECTIONS.map((s) => [s, zero()])) as Record<CutoverSection, Counts>
  const errors: Errors = []
  const conflicts: Conflicts = []
  const result = (o: Partial<CutoverResult> = {}): CutoverResult => ({ dryRun, applied: false, counts, errors, conflicts, people: { named: 0, linked: 0, notLinked: 0 }, fileError: null, bundleHash: null, ...o })
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) return result({ fileError: 'not_an_object' })
  const b = bundle as Record<string, unknown>
  if (b.format !== CUTOVER_FORMAT) return result({ fileError: 'wrong_format' })
  if (b.version !== 1) return result({ fileError: 'wrong_version' })
  const total = CUTOVER_SECTIONS.reduce((n, s) => n + (Array.isArray(b[s]) ? (b[s] as unknown[]).length : 0), 0)
  if (!total) return result({ fileError: 'empty' })
  if (CUTOVER_SECTIONS.some((s) => Array.isArray(b[s]) && (b[s] as unknown[]).length > CUTOVER_MAX_ROWS)) return result({ fileError: 'too_large' })
  const bundleHash = hashOf(bundle)
  await tx.execute(sql`set local statement_timeout = '60s'`)

  const inputHash = hashOf({ op: 'cutover', bundleHash })
  if (!dryRun && commandId) {
    const prior = await priorReceipt<CutoverResult>(tx, me, commandId, inputHash)
    if (prior) return prior
  }

  const plans = parseSection(b.plans, CutoverPlan, 'plans', errors)
  const exps = parseSection(b.expectations, CutoverExpectation, 'expectations', errors)
  const idpRows = parseSection(b.idps, CutoverIdp, 'idps', errors)
  const certs = parseSection(b.certifications, CutoverCertification, 'certifications', errors)
  const legacy = parseSection(b.legacyResults, CutoverLegacyResult, 'legacyResults', errors)
  for (const [section, rows] of [['plans', plans], ['expectations', exps], ['idps', idpRows], ['certifications', certs], ['legacyResults', legacy]] as const) {
    counts[section].error += rows.filter((r) => r === null).length
    // The same sourceRef twice in one section is a mistake in the file.
    const seen = new Set<string>()
    rows.forEach((r, index) => {
      if (!r) return
      if (seen.has(r.sourceRef)) {
        errors.push({ section, index, code: 'duplicate_ref', value: r.sourceRef })
        counts[section].error++
        ;(rows as (typeof r | null)[])[index] = null
      }
      seen.add(r.sourceRef)
    })
  }

  // ---- references (batched: one query per table, in chunks) ----
  const employeeIds = [
    ...new Set([
      ...plans.flatMap((p) => (p ? [p.supervisorEmployeeId] : [])),
      ...[...exps, ...certs, ...legacy].flatMap((r) => (r ? [r.employeeId] : [])),
    ]),
  ]
  const staff = await inChunks(employeeIds, (part) => tx.select().from(staffProfiles).where(inArray(staffProfiles.employeeId, part)))
  const byEmp = new Map(staff.map((s) => [s.employeeId, s]))
  const tracks = new Map((await tx.select().from(careerTracks)).map((t) => [t.code, t]))
  const comps = new Map((await tx.select().from(competencies)).map((c) => [c.code, c]))
  const cycleRows = await tx.select().from(hrCycles)
  const cycleByLabel = (label: string) => cycleRows.filter((c) => c.label === label && c.state !== 'draft' && c.state !== 'archived')
  const approved = await tx
    .select({ id: skills.id, aliases: skills.aliases, revisionId: skills.currentRevisionId, title: skillRevisions.title, fcLinks: skillRevisions.fcLinks })
    .from(skills)
    .innerJoin(skillRevisions, eq(skillRevisions.id, skills.currentRevisionId))
    .where(eq(skills.state, 'approved'))
  const skillByName = (name: string) => approved.filter((s) => s.title === name || s.aliases.includes(name))
  const refused = (section: CutoverSection, index: number, code: string, value?: string) => {
    errors.push({ section, index, code, ...(value ? { value } : {}) })
    counts[section].error++
  }
  const conflict = (section: CutoverSection, index: number, code: string) => {
    conflicts.push({ section, index, code })
    counts[section].conflict++
  }
  const refsOf = (rows: ({ sourceRef: string } | null)[]) => [...new Set(rows.flatMap((r) => (r ? [r.sourceRef] : [])))]
  const taken = (rows: { sourceRef: string | null }[]) => new Set(rows.map((r) => r.sourceRef).filter((x): x is string => !!x))
  const existingExps = await inChunks(refsOf(exps), (part) => tx.select().from(expectations).where(inArray(expectations.sourceRef, part)))
  const existingRefs = {
    plans: taken(await inChunks(refsOf(plans), (part) => tx.select({ sourceRef: teamPlans.sourceRef }).from(teamPlans).where(inArray(teamPlans.sourceRef, part)))),
    expectations: taken(existingExps),
    idps: taken(await inChunks(refsOf(idpRows), (part) => tx.select({ sourceRef: idps.sourceRef }).from(idps).where(inArray(idps.sourceRef, part)))),
    certifications: taken(await inChunks(refsOf(certs), (part) => tx.select({ sourceRef: certifications.sourceRef }).from(certifications).where(inArray(certifications.sourceRef, part)))),
    legacyResults: taken(await inChunks(refsOf(legacy), (part) => tx.select({ sourceRef: legacyResults.sourceRef }).from(legacyResults).where(inArray(legacyResults.sourceRef, part)))),
  }
  const expBySourceRef = new Map(existingExps.map((e) => [e.sourceRef!, e]))
  // What Yoda holds for the people the file names, per cycle and person (expectations, IDPs) or supervisor (plans).
  const staffIds = staff.map((s) => s.id)
  const heldExps = new Set(
    (await inChunks(staffIds, (part) => tx.select({ cycleId: expectations.cycleId, staffId: expectations.staffId }).from(expectations).where(inArray(expectations.staffId, part)))).map((e) => `${e.cycleId}:${e.staffId}`),
  )
  const heldIdps = new Map(
    (await inChunks(staffIds, (part) => tx.select({ cycleId: idps.cycleId, staffId: idps.staffId, humanText: idps.humanText, sourceRef: idps.sourceRef }).from(idps).where(inArray(idps.staffId, part)))).map((d) => [`${d.cycleId}:${d.staffId}`, d]),
  )
  const heldPlans = new Set(
    (await inChunks(staffIds, (part) => tx.select({ cycleId: teamPlans.cycleId, supervisorId: teamPlans.supervisorId }).from(teamPlans).where(inArray(teamPlans.supervisorId, part)))).map((p) => `${p.cycleId}:${p.supervisorId}`),
  )

  // ---- certifications and exam history (first: expectations read the certified level) ----
  const certPlan: (z.infer<typeof CutoverCertification> & { staffId: string; trackId: string })[] = []
  certs.forEach((r, i) => {
    if (!r) return
    if (existingRefs.certifications.has(r.sourceRef)) return void counts.certifications.unchanged++
    const s = byEmp.get(r.employeeId)
    const t = tracks.get(r.trackCode)
    if (!s) return refused('certifications', i, 'unknown_employee', r.employeeId)
    if (!t) return refused('certifications', i, 'unknown_track', r.trackCode)
    if (r.level > t.maxLevel) return refused('certifications', i, 'above_track_max', r.trackCode)
    if (r.expiresOn && r.expiresOn < r.effectiveFrom) return refused('certifications', i, 'bad_dates')
    certPlan.push({ ...r, staffId: s.id, trackId: t.id })
    counts.certifications.create++
  })
  const legacyPlan: (z.infer<typeof CutoverLegacyResult> & { staffId: string; trackId: string | null })[] = []
  legacy.forEach((r, i) => {
    if (!r) return
    if (existingRefs.legacyResults.has(r.sourceRef)) return void counts.legacyResults.unchanged++
    const s = byEmp.get(r.employeeId)
    if (!s) return refused('legacyResults', i, 'unknown_employee', r.employeeId)
    const t = r.trackCode ? tracks.get(r.trackCode) : null
    if (r.trackCode && !t) return refused('legacyResults', i, 'unknown_track', r.trackCode)
    legacyPlan.push({ ...r, staffId: s.id, trackId: t?.id ?? null })
    counts.legacyResults.create++
  })

  // ---- expectations ----
  const expPlan: (z.infer<typeof CutoverExpectation> & { staffId: string; trackId: string; cycleId: string })[] = []
  const expByRef = new Map<string, { cycleId: string; staffId: string; existing: boolean }>()
  const pairsInFile = new Set<string>()
  for (const [i, r] of exps.entries()) {
    if (!r) continue
    const had = expBySourceRef.get(r.sourceRef)
    if (had) {
      expByRef.set(r.sourceRef, { cycleId: had.cycleId, staffId: had.staffId, existing: true })
      counts.expectations.unchanged++
      continue
    }
    const s = byEmp.get(r.employeeId)
    const t = tracks.get(r.trackCode)
    const cs = cycleByLabel(r.cycleLabel)
    if (!s) {
      refused('expectations', i, 'unknown_employee', r.employeeId)
      continue
    }
    if (!t) {
      refused('expectations', i, 'unknown_track', r.trackCode)
      continue
    }
    if (cs.length !== 1) {
      refused('expectations', i, cs.length ? 'ambiguous_cycle' : 'unknown_cycle', r.cycleLabel)
      continue
    }
    if (r.expectedLevel > t.maxLevel) {
      refused('expectations', i, 'above_track_max', r.trackCode)
      continue
    }
    const key = `${cs[0]!.id}:${s.id}`
    if (pairsInFile.has(key)) {
      refused('expectations', i, 'duplicate_person', r.employeeId)
      continue
    }
    pairsInFile.add(key)
    if (heldExps.has(key)) {
      conflict('expectations', i, 'expectation_exists')
      continue
    }
    expPlan.push({ ...r, staffId: s.id, trackId: t.id, cycleId: cs[0]!.id })
    expByRef.set(r.sourceRef, { cycleId: cs[0]!.id, staffId: s.id, existing: false })
    counts.expectations.create++
  }

  // ---- IDPs (the supervisor's text, for an expectation in the file or already imported) ----
  const idpPlan: (z.infer<typeof CutoverIdp> & { cycleId: string; staffId: string })[] = []
  for (const [i, r] of idpRows.entries()) {
    if (!r) continue
    if (existingRefs.idps.has(r.sourceRef)) {
      counts.idps.unchanged++
      continue
    }
    const e = expByRef.get(r.expectationRef)
    if (!e) {
      refused('idps', i, 'unknown_expectation', r.expectationRef)
      continue
    }
    if (e.existing) {
      // The expectation came earlier: its IDP exists already (empty or written in Yoda).
      const had = heldIdps.get(`${e.cycleId}:${e.staffId}`)
      if (had && (had.humanText || had.sourceRef)) {
        conflict('idps', i, 'idp_exists')
        continue
      }
    }
    idpPlan.push({ ...r, cycleId: e.cycleId, staffId: e.staffId })
    counts.idps.create++
  }

  // ---- team plans ----
  type PlanPlan = z.infer<typeof CutoverPlan> & { index: number; cycleId: string; supervisorId: string; basketIds: { id: string; revisionId: string }[]; choices: { trackId: string; competencyId: string; id: string; revisionId: string }[] }
  const planPlan: PlanPlan[] = []
  for (const [i, r] of plans.entries()) {
    if (!r) continue
    if (existingRefs.plans.has(r.sourceRef)) {
      counts.plans.unchanged++
      continue
    }
    const s = byEmp.get(r.supervisorEmployeeId)
    const cs = cycleByLabel(r.cycleLabel)
    if (!s) {
      refused('plans', i, 'unknown_employee', r.supervisorEmployeeId)
      continue
    }
    if (cs.length !== 1) {
      refused('plans', i, cs.length ? 'ambiguous_cycle' : 'unknown_cycle', r.cycleLabel)
      continue
    }
    const one = (name: string) => {
      const found = skillByName(name)
      return found.length === 1 ? found[0]! : found.length ? 'ambiguous_skill' : 'unknown_skill'
    }
    let bad: [string, string] | null = null
    const basketIds: PlanPlan['basketIds'] = []
    for (const name of new Set(r.basket)) {
      const k = one(name)
      if (typeof k === 'string') {
        bad = [k, name]
        break
      }
      basketIds.push({ id: k.id, revisionId: k.revisionId! })
    }
    const choices: PlanPlan['choices'] = []
    for (const c of r.skills) {
      if (bad) break
      const t = tracks.get(c.trackCode)
      const comp = comps.get(c.competencyCode)
      if (!t) bad = ['unknown_track', c.trackCode]
      else if (!comp) bad = ['unknown_competency', c.competencyCode]
      else {
        const k = one(c.skillTitle)
        if (typeof k === 'string') bad = [k, c.skillTitle]
        else if (!k.fcLinks.some((l) => l.code === comp.code)) bad = ['skill_not_linked', c.skillTitle]
        else if (!choices.some((x) => x.trackId === t.id && x.competencyId === comp.id && x.id === k.id)) choices.push({ trackId: t.id, competencyId: comp.id, id: k.id, revisionId: k.revisionId! })
      }
    }
    if (bad) {
      refused('plans', i, bad[0], bad[1])
      continue
    }
    if (heldPlans.has(`${cs[0]!.id}:${s.id}`)) {
      conflict('plans', i, 'plan_exists')
      continue
    }
    planPlan.push({ ...r, index: i, cycleId: cs[0]!.id, supervisorId: s.id, basketIds: [...new Map(basketIds.map((x) => [x.id, x])).values()], choices })
    counts.plans.create++
  }

  const named = new Set(employeeIds.filter((e) => byEmp.has(e)))
  const people = { named: named.size, linked: [...named].filter((e) => !!byEmp.get(e)!.personId).length, notLinked: [...named].filter((e) => !byEmp.get(e)!.personId).length }
  if (errors.length) return result({ people, bundleHash })

  // ---- apply: one run, everything or nothing (a dry run writes it in a savepoint and rolls it back) ----
  const [importer] = await tx.select({ id: staffProfiles.id }).from(staffProfiles).where(eq(staffProfiles.personId, me.id))
  const write = async (w: Tx) => {
    const [run] = await w.insert(hrImportRuns).values({ kind: 'cutover', bundleHash, counts, createdBy: me.id, commandId: commandId ?? null }).returning()
    const runId = run!.id
    const policy = await latestPolicy(w)
    // One audit row per item written (as the catalogue import, security review L6), naming the person.
    const staffById = new Map(staff.map((x) => [x.id, x]))
    const items: AuditInput[] = []
    const about = (staffId: string) => {
      const x = staffById.get(staffId)!
      return { subjectStaffId: x.id, subjectPersonId: x.personId, subjectName: x.displayName }
    }
    const item = (action: AuditInput['action'], objectKind: string, objectId: string, staffId: string, after: Record<string, unknown>) =>
      items.push({ actorId: me.id, action, objectKind, objectId, ...about(staffId), reason: IMPORT_REASON, after: { ...after, runId } })

    const byId = new Map(staff.map((x) => [x.id, x]))
    const certRows = await inChunks(certPlan, (part) =>
      w
        .insert(certifications)
        .values(
          part.map((c) => ({
            staffId: c.staffId,
            trackId: c.trackId,
            level: c.level,
            effectiveFrom: c.effectiveFrom,
            expiresOn: c.expiresOn === undefined ? expiryFor(c.effectiveFrom, c.level, policy?.rules ?? null) : c.expiresOn,
            basis: 'import',
            conditional: c.conditional,
            verified: false,
            policyId: policy?.id ?? null,
            reason: IMPORT_REASON,
            sourceRef: c.sourceRef,
            importRunId: runId,
            // The importer recorded it: verifying it needs someone else (M1).
            createdBy: me.id,
            subjectPersonId: byId.get(c.staffId)?.personId ?? null,
          })),
        )
        .returning(),
    )
    const certByRef = new Map(certRows.map((c) => [c.sourceRef!, c]))
    for (const c of certPlan) item('cert_create', 'certification', certByRef.get(c.sourceRef)!.id, c.staffId, { track: c.trackCode, level: c.level, effectiveFrom: c.effectiveFrom, expiresOn: certByRef.get(c.sourceRef)!.expiresOn, sourceRef: c.sourceRef })

    const legacyRows = await inChunks(legacyPlan, (part) =>
      w
        .insert(legacyResults)
        .values(
          part.map((l) => ({
            staffId: l.staffId,
            trackId: l.trackId,
            requestedLevel: l.requestedLevel,
            resultLevel: l.resultLevel,
            score: l.score === null ? null : String(l.score),
            examDate: l.examDate,
            documentStatus: l.documentStatus,
            conditional: l.conditional,
            sourceRef: l.sourceRef,
            importRunId: runId,
          })),
        )
        .returning({ id: legacyResults.id, sourceRef: legacyResults.sourceRef }),
    )
    const legacyByRef = new Map(legacyRows.map((l) => [l.sourceRef!, l.id]))
    for (const l of legacyPlan) item('cutover_import', 'legacy_result', legacyByRef.get(l.sourceRef)!, l.staffId, { track: l.trackCode, resultLevel: l.resultLevel, examDate: l.examDate, sourceRef: l.sourceRef })

    const allCerts = await certificationsOf(w, [...new Set(expPlan.map((e) => e.staffId))])
    const expRows = await inChunks(expPlan, (part) =>
      w
        .insert(expectations)
        .values(
          part.map((e) => {
            const summary = summaryOf(allCerts.get(e.staffId) ?? [], e.trackId)
            return { cycleId: e.cycleId, staffId: e.staffId, seq: 1, trackId: e.trackId, expectedLevel: e.expectedLevel, currentLevel: summary.level, basis: summary.level === null ? ('unknown' as const) : ('certified' as const), reason: e.reason, setBy: null, setByRole: 'import' as const, sourceRef: e.sourceRef, importRunId: runId }
          }),
        )
        .returning(),
    )
    const expRowByRef = new Map(expRows.map((e) => [e.sourceRef!, e]))
    for (const e of expPlan) item('expectation_set', 'expectation', expRowByRef.get(e.sourceRef)!.id, e.staffId, { seq: 1, track: e.trackCode, expectedLevel: e.expectedLevel, cycle: e.cycleLabel, sourceRef: e.sourceRef })
    await inChunks(expRows, (part) =>
      w
        .insert(idps)
        .values(part.map((e) => ({ cycleId: e.cycleId, staffId: e.staffId, expectationId: e.id, expectationSeq: 1 })))
        .onConflictDoNothing()
        .returning({ id: idps.id }),
    )

    const idpTargets = new Map(
      (await inChunks([...new Set(idpPlan.map((d) => d.staffId))], (part) => w.select().from(idps).where(inArray(idps.staffId, part)).for('update'))).map((d) => [`${d.cycleId}:${d.staffId}`, d]),
    )
    for (const d of idpPlan) {
      const idp = idpTargets.get(`${d.cycleId}:${d.staffId}`)
      if (!idp) continue
      await w.update(idps).set({ humanText: d.text, humanSeq: idp.expectationSeq, sourceRef: d.sourceRef, importRunId: runId }).where(eq(idps.id, idp.id))
      item('idp_update', 'idp', idp.id, d.staffId, { length: d.text.length, seq: idp.expectationSeq, sourceRef: d.sourceRef })
    }

    for (const p of planPlan) {
      // Written as a draft first: an imported approved plan is approved only when complete, as in Yoda (L1).
      const [plan] = await w.insert(teamPlans).values({ cycleId: p.cycleId, supervisorId: p.supervisorId, state: 'draft', sourceRef: p.sourceRef, importRunId: runId, createdBy: me.id }).returning()
      if (p.basketIds.length) await w.insert(teamPlanSkills).values(p.basketIds.map((s) => ({ planId: plan!.id, skillId: s.id, revisionId: s.revisionId })))
      if (p.choices.length) await w.insert(teamPlanSkills).values(p.choices.map((c) => ({ planId: plan!.id, trackId: c.trackId, competencyId: c.competencyId, skillId: c.id, revisionId: c.revisionId })))
      let selfApproved = false
      if (p.state === 'approved') {
        const cycle = cycleRows.find((c) => c.id === p.cycleId)!
        const view = await planView(w, cycle, staffById.get(p.supervisorId)!, { hrAdmin: true, ownPlan: false })
        if (view.problems.length) {
          counts.plans.create--
          refused('plans', p.index, 'plan_incomplete', view.problems.join(' '))
          continue
        }
        selfApproved = importer?.id === p.supervisorId
        await w
          .update(teamPlans)
          .set({ state: 'approved', approvedAt: new Date(), approvedBy: me.id, selfApproved, snapshot: { ...planSnapshot(view), imported: true, sourceRef: p.sourceRef } })
          .where(eq(teamPlans.id, plan!.id))
      }
      item(p.state === 'approved' ? 'plan_approve' : 'plan_update', 'plan', plan!.id, p.supervisorId, { state: p.state, cycle: p.cycleLabel, basket: p.basketIds.length, skills: p.choices.length, sourceRef: p.sourceRef, ...(selfApproved ? { selfApproved: true } : {}) })
    }
    if (errors.length) return
    await inChunks(items, async (part) => {
      await audit(w, part)
      return []
    })
    const out = result({ applied: true, people, bundleHash })
    const row = { actorId: me.id, action: 'cutover_import' as const, objectKind: 'import', objectId: runId, reason: IMPORT_REASON, after: { bundleHash, counts, runId } }
    if (commandId) await auditCommand(w, { ...row, commandId }, inputHash, out)
    else await audit(w, row)
  }
  await tx
    .transaction(async (sp) => {
      await write(sp)
      if (dryRun || errors.length) throw ROLLBACK
    })
    .catch((e: unknown) => {
      if (e !== ROLLBACK) throw e
    })
  return result({ applied: !dryRun && !errors.length, people, bundleHash })
}
