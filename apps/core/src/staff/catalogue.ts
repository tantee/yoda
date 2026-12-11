import {
  CareerTrackInput,
  CatalogueSkill,
  CATALOGUE_IMPORT_MAX_ROWS,
  CertPolicyInput,
  CompetencyInput,
  RubricInput,
  type CareerTrack,
  type CareerTrackPatch,
  type CatalogueImportResult,
  type CatalogueSection,
  type CertPolicy,
  type Competency,
  type CompetencyPatch,
  type Me,
  type RubricDetail,
  type RubricState,
  type RubricVersion,
} from '@yoda/shared'
import { asc, desc, eq, inArray, sql } from 'drizzle-orm'
import type { z } from 'zod'
import { HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { careerTracks, certPolicies, competencies, people, rubricCriteria, rubricThresholds, rubricVersions, skillRevisions, skills, trackRequirements } from '../db/schema.js'
import { auditCommand, hashOf, priorReceipt } from './competency.js'
import { audit } from './service.js'
import { approvedSkillsForExport, contentHash, insertRevision, insertSkill, normalizeContent } from './skills.js'

/**
 * The competency catalogue (proposal §6.2, D11): competencies, career tracks, rubric versions and certification
 * policies. The organisation's own data: HR admins enter it or import a JSON bundle; nothing ships with Yoda.
 * Every enrolled staff member reads it (drafts of rubric versions: HR readers only).
 */

type CompRow = typeof competencies.$inferSelect
type TrackRow = typeof careerTracks.$inferSelect

const compOut = (r: CompRow): Competency => ({ id: r.id, code: r.code, titleTh: r.titleTh, titleEn: r.titleEn, description: r.description, active: r.active })
const trackOut = (r: TrackRow): CareerTrack => ({ id: r.id, code: r.code, nameTh: r.nameTh, nameEn: r.nameEn, groupCode: r.groupCode, maxLevel: r.maxLevel, active: r.active })

const codeTaken = () => invalidState('code_taken')

/** The reason on each item an import writes (one access history row per item, as the manual routes write: L6). */
const IMPORT_REASON = 'catalogue import'

// ---- competencies and tracks ----

export async function listCompetencies(db: Db | Tx): Promise<Competency[]> {
  return (await db.select().from(competencies).orderBy(asc(competencies.code))).map(compOut)
}

export async function listTracks(db: Db | Tx): Promise<CareerTrack[]> {
  return (await db.select().from(careerTracks).orderBy(asc(careerTracks.code))).map(trackOut)
}

const compFields = (r: Pick<CompRow, 'titleTh' | 'titleEn' | 'description' | 'active'>) => ({ titleTh: r.titleTh, titleEn: r.titleEn, description: r.description, active: r.active })
const trackFields = (r: Pick<TrackRow, 'nameTh' | 'nameEn' | 'groupCode' | 'maxLevel' | 'active'>) => ({ nameTh: r.nameTh, nameEn: r.nameEn, groupCode: r.groupCode, maxLevel: r.maxLevel, active: r.active })

export async function createCompetency(tx: Tx, me: Me, input: CompetencyInput): Promise<Competency> {
  const [exists] = await tx.select({ id: competencies.id }).from(competencies).where(eq(competencies.code, input.code))
  if (exists) throw codeTaken()
  const [row] = await tx.insert(competencies).values(input).returning()
  await audit(tx, { actorId: me.id, action: 'catalogue_create', objectKind: 'competency', objectId: row!.id, after: { code: row!.code, ...compFields(row!) } })
  return compOut(row!)
}

export async function updateCompetency(tx: Tx, me: Me, id: string, patch: CompetencyPatch): Promise<Competency> {
  const [before] = await tx.select().from(competencies).where(eq(competencies.id, id)).for('update')
  if (!before) throw notFound()
  const [row] = await tx.update(competencies).set({ ...patch, updatedAt: sql`now()` }).where(eq(competencies.id, id)).returning()
  await audit(tx, { actorId: me.id, action: 'catalogue_update', objectKind: 'competency', objectId: id, before: { code: before.code, ...compFields(before) }, after: { code: row!.code, ...compFields(row!) } })
  return compOut(row!)
}

export async function createTrack(tx: Tx, me: Me, input: CareerTrackInput): Promise<CareerTrack> {
  const [exists] = await tx.select({ id: careerTracks.id }).from(careerTracks).where(eq(careerTracks.code, input.code))
  if (exists) throw codeTaken()
  const [row] = await tx.insert(careerTracks).values(input).returning()
  await audit(tx, { actorId: me.id, action: 'catalogue_create', objectKind: 'track', objectId: row!.id, after: { code: row!.code, ...trackFields(row!) } })
  return trackOut(row!)
}

export async function updateTrack(tx: Tx, me: Me, id: string, patch: CareerTrackPatch): Promise<CareerTrack> {
  const [before] = await tx.select().from(careerTracks).where(eq(careerTracks.id, id)).for('update')
  if (!before) throw notFound()
  const [row] = await tx.update(careerTracks).set({ ...patch, updatedAt: sql`now()` }).where(eq(careerTracks.id, id)).returning()
  await audit(tx, { actorId: me.id, action: 'catalogue_update', objectKind: 'track', objectId: id, before: { code: before.code, ...trackFields(before) }, after: { code: row!.code, ...trackFields(row!) } })
  return trackOut(row!)
}

// ---- rubric versions ----

async function names(db: Db | Tx, ids: (string | null)[]): Promise<Map<string, string>> {
  const list = [...new Set(ids.filter((x): x is string => !!x))]
  if (!list.length) return new Map()
  return new Map((await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, list))).map((p) => [p.id, p.name]))
}

/** Rubric versions: HR readers see drafts too; everyone else approved and retired ones. */
export async function listRubrics(db: Db | Tx, reader: boolean): Promise<RubricVersion[]> {
  const rows = await db.select().from(rubricVersions).orderBy(desc(rubricVersions.createdAt))
  const shown = reader ? rows : rows.filter((r) => r.state !== 'draft')
  if (!shown.length) return []
  const ids = shown.map((r) => r.id)
  const count = async (t: typeof trackRequirements | typeof rubricCriteria | typeof rubricThresholds) =>
    new Map(
      (await db.select({ id: t.rubricVersionId, n: sql<number>`count(*)::int` }).from(t).where(inArray(t.rubricVersionId, ids)).groupBy(t.rubricVersionId)).map((r) => [r.id, Number(r.n)]),
    )
  const [req, crit, thr, who] = await Promise.all([count(trackRequirements), count(rubricCriteria), count(rubricThresholds), names(db, shown.map((r) => r.approvedBy))])
  return shown.map((r) => ({
    id: r.id,
    label: r.label,
    state: r.state as RubricState,
    approvedBy: r.approvedBy ? (who.get(r.approvedBy) ?? null) : null,
    approvedAt: r.approvedAt?.toISOString() ?? null,
    sourceHash: r.sourceHash,
    createdAt: r.createdAt.toISOString(),
    counts: { requirements: req.get(r.id) ?? 0, criteria: crit.get(r.id) ?? 0, thresholds: thr.get(r.id) ?? 0 },
  }))
}

export async function rubricDetail(db: Db | Tx, id: string, reader: boolean): Promise<RubricDetail> {
  const [info] = (await listRubrics(db, reader)).filter((r) => r.id === id)
  if (!info) throw notFound()
  const [comps, tracks] = await Promise.all([db.select({ id: competencies.id, code: competencies.code }).from(competencies), db.select({ id: careerTracks.id, code: careerTracks.code }).from(careerTracks)])
  const comp = new Map(comps.map((c) => [c.id, c.code]))
  const track = new Map(tracks.map((t) => [t.id, t.code]))
  const [req, crit, thr] = await Promise.all([
    db.select().from(trackRequirements).where(eq(trackRequirements.rubricVersionId, id)),
    db.select().from(rubricCriteria).where(eq(rubricCriteria.rubricVersionId, id)).orderBy(asc(rubricCriteria.code)),
    db.select().from(rubricThresholds).where(eq(rubricThresholds.rubricVersionId, id)),
  ])
  return {
    ...info,
    requirements: req
      .map((r) => ({ trackCode: track.get(r.trackId)!, competencyCode: comp.get(r.competencyId)!, careerLevel: r.careerLevel, requiredLevel: r.requiredLevel }))
      .sort((a, b) => a.trackCode.localeCompare(b.trackCode) || a.careerLevel - b.careerLevel || a.competencyCode.localeCompare(b.competencyCode)),
    criteria: crit.map((r) => ({ competencyCode: comp.get(r.competencyId)!, variant: r.variant, level: r.level, code: r.code, title: r.title, manualReview: r.manualReview, rule: r.rule })),
    thresholds: thr.map((r) => ({ competencyCode: comp.get(r.competencyId)!, variant: r.variant, level: r.level, minPercent: Number(r.minPercent), operator: r.operator as '>' | '>=' })),
  }
}

/** Approve a draft (it becomes immutable) or retire an approved version (a trigger enforces both in the database too). */
export async function setRubricState(tx: Tx, me: Me, id: string, state: 'approved' | 'retired', reason: string): Promise<void> {
  const [row] = await tx.select().from(rubricVersions).where(eq(rubricVersions.id, id)).for('update')
  if (!row) throw notFound()
  if (state === 'approved' && row.state !== 'draft') throw invalidState('rubric_not_draft')
  if (state === 'retired' && row.state !== 'approved') throw invalidState('rubric_not_approved')
  await tx
    .update(rubricVersions)
    .set(state === 'approved' ? { state, approvedBy: me.id, approvedAt: sql`now()` } : { state })
    .where(eq(rubricVersions.id, id))
  await audit(tx, { actorId: me.id, action: state === 'approved' ? 'rubric_approve' : 'rubric_retire', objectKind: 'rubric', objectId: id, reason, before: { state: row.state, label: row.label }, after: { state } })
}

// ---- certification policies ----

export async function listPolicies(db: Db | Tx): Promise<CertPolicy[]> {
  const rows = await db.select().from(certPolicies).orderBy(desc(certPolicies.version))
  const who = await names(db, rows.map((r) => r.createdBy))
  return rows.map((r) => ({ id: r.id, version: r.version, label: r.label, rules: r.rules, createdBy: r.createdBy ? (who.get(r.createdBy) ?? null) : null, createdAt: r.createdAt.toISOString() }))
}

export async function createPolicy(tx: Tx, me: Me, input: CertPolicyInput): Promise<CertPolicy> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('hr:policies'))`)
  const [{ next }] = (await tx.execute<{ next: number }>(sql`select coalesce(max(version), 0) + 1 as next from cert_policies`)) as unknown as [{ next: number }]
  const [row] = await tx.insert(certPolicies).values({ version: Number(next), label: input.label, rules: input.rules, createdBy: me.id }).returning()
  await audit(tx, { actorId: me.id, action: 'policy_create', objectKind: 'policy', objectId: row!.id, after: { version: row!.version, label: row!.label, rules: row!.rules } })
  return { id: row!.id, version: row!.version, label: row!.label, rules: row!.rules, createdBy: me.displayName, createdAt: row!.createdAt.toISOString() }
}

// ---- import and export (JSON bundle) ----

type Counts = { create: number; update: number; unchanged: number; error: number }
const zero = (): Counts => ({ create: 0, update: 0, unchanged: 0, error: 0 })

type Plan = {
  result: CatalogueImportResult
  apply: (tx: Tx, me: Me) => Promise<void>
}

function parseList<T extends z.ZodTypeAny>(raw: unknown, schema: T, section: CatalogueSection, errors: CatalogueImportResult['errors']): (z.infer<T> | null)[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    errors.push({ section, index: -1, code: 'not_a_list' })
    return []
  }
  if (raw.length > CATALOGUE_IMPORT_MAX_ROWS) {
    errors.push({ section, index: -1, code: 'too_many_rows' })
    return []
  }
  return raw.map((item, index) => {
    const p = schema.safeParse(item)
    if (p.success) return p.data
    errors.push({ section, index, code: 'invalid', value: p.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 300) })
    return null
  })
}

/**
 * Check a bundle against what is stored: per section what it creates, updates, leaves alone, and its errors. Rubric
 * versions arrive as new drafts (an approved one never changes); policies as a new version when they differ from
 * the latest; skills as draft revisions waiting for approval (origin `import`), matched by code, else by title.
 */
async function plan(tx: Tx, bundle: unknown): Promise<Plan> {
  const errors: CatalogueImportResult['errors'] = []
  const counts = { competencies: zero(), tracks: zero(), rubric: zero(), policy: zero(), skills: zero() }
  const result = (fileError: string | null = null): CatalogueImportResult => ({ dryRun: true, applied: false, counts, errors, fileError })
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) return { result: result('not_an_object'), apply: async () => {} }
  const b = bundle as Record<string, unknown>
  if (!['competencies', 'tracks', 'rubric', 'policy', 'skills'].some((k) => b[k] !== undefined)) return { result: result('empty'), apply: async () => {} }

  const writes: ((tx: Tx, me: Me) => Promise<void>)[] = []
  const dupes = <T>(list: (T | null)[], key: (x: T) => string, section: CatalogueSection) => {
    const seen = new Set<string>()
    list.forEach((x, index) => {
      if (!x) return
      const k = key(x)
      if (seen.has(k)) {
        errors.push({ section, index, code: 'duplicate', value: k })
        list[index] = null
      }
      seen.add(k)
    })
  }

  // Competencies.
  const comps = parseList(b.competencies, CompetencyInput, 'competencies', errors)
  dupes(comps, (c) => c.code, 'competencies')
  const storedComps = new Map((await tx.select().from(competencies)).map((r) => [r.code, r]))
  for (const c of comps) {
    if (!c) {
      counts.competencies.error++
      continue
    }
    const old = storedComps.get(c.code)
    if (!old) {
      counts.competencies.create++
      writes.push(async (t, me) => {
        const [row] = await t.insert(competencies).values(c).returning()
        await audit(t, { actorId: me.id, action: 'catalogue_create', objectKind: 'competency', objectId: row!.id, reason: IMPORT_REASON, after: { code: row!.code, ...compFields(row!) } })
      })
    } else if (hashOf(compFields(old)) !== hashOf(compFields(c))) {
      counts.competencies.update++
      writes.push(async (t, me) => {
        const [row] = await t.update(competencies).set({ ...compFields(c), updatedAt: sql`now()` }).where(eq(competencies.id, old.id)).returning()
        await audit(t, { actorId: me.id, action: 'catalogue_update', objectKind: 'competency', objectId: old.id, reason: IMPORT_REASON, before: { code: old.code, ...compFields(old) }, after: { code: row!.code, ...compFields(row!) } })
      })
    } else counts.competencies.unchanged++
  }
  const compCodes = new Set([...storedComps.keys(), ...comps.filter((c): c is CompetencyInput => !!c).map((c) => c.code)])

  // Tracks.
  const tracks = parseList(b.tracks, CareerTrackInput, 'tracks', errors)
  dupes(tracks, (t) => t.code, 'tracks')
  const storedTracks = new Map((await tx.select().from(careerTracks)).map((r) => [r.code, r]))
  for (const t of tracks) {
    if (!t) {
      counts.tracks.error++
      continue
    }
    const old = storedTracks.get(t.code)
    if (!old) {
      counts.tracks.create++
      writes.push(async (x, me) => {
        const [row] = await x.insert(careerTracks).values(t).returning()
        await audit(x, { actorId: me.id, action: 'catalogue_create', objectKind: 'track', objectId: row!.id, reason: IMPORT_REASON, after: { code: row!.code, ...trackFields(row!) } })
      })
    } else if (hashOf(trackFields(old)) !== hashOf(trackFields(t))) {
      counts.tracks.update++
      writes.push(async (x, me) => {
        const [row] = await x.update(careerTracks).set({ ...trackFields(t), updatedAt: sql`now()` }).where(eq(careerTracks.id, old.id)).returning()
        await audit(x, { actorId: me.id, action: 'catalogue_update', objectKind: 'track', objectId: old.id, reason: IMPORT_REASON, before: { code: old.code, ...trackFields(old) }, after: { code: row!.code, ...trackFields(row!) } })
      })
    } else counts.tracks.unchanged++
  }
  const trackCodes = new Set([...storedTracks.keys(), ...tracks.filter((t): t is CareerTrackInput => !!t).map((t) => t.code)])

  // A rubric version: a new draft, unless the same content is already stored under that label.
  if (b.rubric !== undefined) {
    const p = RubricInput.safeParse(b.rubric)
    if (!p.success) {
      counts.rubric.error++
      errors.push({ section: 'rubric', index: 0, code: 'invalid', value: p.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 300) })
    } else {
      const r = p.data
      const sourceHash = hashOf(r)
      const bad: string[] = []
      for (const q of r.requirements) {
        if (!trackCodes.has(q.trackCode)) bad.push(`unknown_track:${q.trackCode}`)
        if (!compCodes.has(q.competencyCode)) bad.push(`unknown_competency:${q.competencyCode}`)
      }
      for (const x of [...r.criteria, ...r.thresholds]) if (!compCodes.has(x.competencyCode)) bad.push(`unknown_competency:${x.competencyCode}`)
      const keys = (l: string[]) => l.length !== new Set(l).size
      if (keys(r.requirements.map((q) => `${q.trackCode}|${q.competencyCode}|${q.careerLevel}`))) bad.push('duplicate:requirements')
      if (keys(r.criteria.map((x) => x.code))) bad.push('duplicate:criteria')
      if (keys(r.thresholds.map((x) => `${x.competencyCode}|${x.variant}|${x.level}`))) bad.push('duplicate:thresholds')
      const [same] = await tx.select().from(rubricVersions).where(eq(rubricVersions.label, r.label))
      if (bad.length) {
        counts.rubric.error++
        for (const code of [...new Set(bad)].slice(0, 20)) {
          const [c, v] = code.split(':')
          errors.push({ section: 'rubric', index: 0, code: c!, value: v })
        }
      } else if (same && same.sourceHash === sourceHash) counts.rubric.unchanged++
      else if (same) {
        counts.rubric.error++
        errors.push({ section: 'rubric', index: 0, code: 'label_taken', value: r.label })
      } else {
        counts.rubric.create++
        writes.push(async (t, me) => {
          const comp = new Map((await t.select({ id: competencies.id, code: competencies.code }).from(competencies)).map((x) => [x.code, x.id]))
          const trk = new Map((await t.select({ id: careerTracks.id, code: careerTracks.code }).from(careerTracks)).map((x) => [x.code, x.id]))
          const [v] = await t.insert(rubricVersions).values({ label: r.label, state: 'draft', sourceHash, createdBy: me.id }).returning({ id: rubricVersions.id })
          const id = v!.id
          if (r.requirements.length) await t.insert(trackRequirements).values(r.requirements.map((q) => ({ rubricVersionId: id, trackId: trk.get(q.trackCode)!, competencyId: comp.get(q.competencyCode)!, careerLevel: q.careerLevel, requiredLevel: q.requiredLevel })))
          if (r.criteria.length) await t.insert(rubricCriteria).values(r.criteria.map((x) => ({ rubricVersionId: id, competencyId: comp.get(x.competencyCode)!, variant: x.variant, level: x.level, code: x.code, title: x.title, manualReview: x.manualReview, rule: x.rule })))
          await audit(t, { actorId: me.id, action: 'catalogue_create', objectKind: 'rubric', objectId: id, reason: IMPORT_REASON, after: { label: r.label, state: 'draft', sourceHash, counts: { requirements: r.requirements.length, criteria: r.criteria.length, thresholds: r.thresholds.length } } })
          if (r.thresholds.length) await t.insert(rubricThresholds).values(r.thresholds.map((x) => ({ rubricVersionId: id, competencyId: comp.get(x.competencyCode)!, variant: x.variant, level: x.level, minPercent: String(x.minPercent), operator: x.operator })))
        })
      }
    }
  }

  // A policy: a new version when it differs from the latest.
  if (b.policy !== undefined) {
    const p = CertPolicyInput.safeParse(b.policy)
    if (!p.success) {
      counts.policy.error++
      errors.push({ section: 'policy', index: 0, code: 'invalid', value: p.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 300) })
    } else {
      const [latest] = await tx.select().from(certPolicies).orderBy(desc(certPolicies.version)).limit(1)
      if (latest && hashOf({ label: latest.label, rules: latest.rules }) === hashOf(p.data)) counts.policy.unchanged++
      else {
        counts.policy.create++
        writes.push(async (t, me) => void (await createPolicy(t, me, p.data)))
      }
    }
  }

  // Skills: draft revisions (approved later by a person).
  const skillRows = parseList(b.skills, CatalogueSkill, 'skills', errors)
  dupes(skillRows, (s) => s.code ?? `title:${s.title.toLowerCase()}`, 'skills')
  const stored = await tx
    .select({ id: skills.id, code: skills.code, state: skills.state, cur: skills.currentRevisionId, drf: skills.draftRevisionId })
    .from(skills)
  const revIds = stored.flatMap((s) => [s.cur, s.drf]).filter((x): x is string => !!x)
  const revs = revIds.length ? new Map((await tx.select({ id: skillRevisions.id, title: skillRevisions.title, hash: skillRevisions.contentHash }).from(skillRevisions).where(inArray(skillRevisions.id, revIds))).map((r) => [r.id, r])) : new Map()
  const byCode = new Map(stored.map((s) => [s.code, s]))
  const byTitle = new Map<string, (typeof stored)[number]>()
  for (const s of stored) {
    if (s.state === 'merged' || s.state === 'cancelled') continue
    const t = (s.cur ? revs.get(s.cur) : s.drf ? revs.get(s.drf) : undefined)?.title
    if (t && !byTitle.has(t.toLowerCase())) byTitle.set(t.toLowerCase(), s)
  }
  skillRows.forEach((s, index) => {
    if (!s) {
      counts.skills.error++
      return
    }
    const unknown = s.fcLinks.map((l) => l.code).filter((c) => !compCodes.has(c))
    if (unknown.length) {
      counts.skills.error++
      errors.push({ section: 'skills', index, code: 'unknown_competency', value: unknown.join(', ') })
      return
    }
    const target = s.code ? byCode.get(s.code) : byTitle.get(s.title.toLowerCase())
    if (s.code && !target) {
      counts.skills.error++
      errors.push({ section: 'skills', index, code: 'unknown_skill', value: s.code })
      return
    }
    const { code: _code, aliases, ...content } = s
    const hash = contentHash(content)
    if (!target) {
      counts.skills.create++
      writes.push(async (t, me) => {
        const { skill, revision } = await insertSkill(t, { actorId: me.id, content, origin: 'import', reason: 'import', aliases })
        await audit(t, { actorId: me.id, action: 'skill_create', objectKind: 'skill', objectId: skill.id, reason: IMPORT_REASON, after: { code: skill.code, seq: revision.seq, title: revision.title, origin: 'import' } })
      })
      return
    }
    if (!['draft', 'approved'].includes(target.state)) {
      counts.skills.error++
      errors.push({ section: 'skills', index, code: 'skill_closed', value: target.code })
      return
    }
    if ([target.cur, target.drf].some((id) => id && revs.get(id)?.hash === hash)) {
      counts.skills.unchanged++
      return
    }
    counts.skills.update++
    writes.push(async (t, me) => {
      const [row] = await t.select().from(skills).where(eq(skills.id, target.id)).for('update')
      const before = row!.draftRevisionId ?? row!.currentRevisionId
      const [prev] = before ? await t.select({ seq: skillRevisions.seq, title: skillRevisions.title }).from(skillRevisions).where(eq(skillRevisions.id, before)) : []
      const out = await insertRevision(t, row!, { actorId: me.id, content: normalizeContent(content), origin: 'import', reason: 'import' })
      await audit(t, { actorId: me.id, action: 'skill_revise', objectKind: 'skill', objectId: row!.id, reason: IMPORT_REASON, before: prev ? { seq: prev.seq, title: prev.title } : null, after: { code: row!.code, seq: out.revision.seq, title: out.revision.title, origin: 'import' } })
    })
  })

  return {
    result: result(),
    apply: async (t, me) => {
      for (const w of writes) await w(t, me)
    },
  }
}

/**
 * Dry run or apply a catalogue bundle (HR admins). Apply refuses a bundle with any error (nothing written) and writes
 * the rest in one transaction, with one `catalogue_import` audit row keeping the result under the command id: the
 * same person repeating it with the same bundle gets that result back.
 */
export async function importCatalogue(tx: Tx, me: Me, bundle: unknown, dryRun: boolean, commandId?: string): Promise<CatalogueImportResult> {
  const inputHash = hashOf({ bundle })
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('hr:catalogue'))`)
  if (!dryRun && commandId) {
    const prior = await priorReceipt<CatalogueImportResult>(tx, me, commandId, inputHash)
    if (prior) return prior
  }
  const { result, apply } = await plan(tx, bundle)
  if (dryRun) return result
  const failed = !!result.fileError || result.errors.length > 0
  if (failed) throw new HttpError(422, { error: 'import_refused' })
  await apply(tx, me)
  const out: CatalogueImportResult = { ...result, dryRun: false, applied: true }
  const row = { actorId: me.id, action: 'catalogue_import' as const, objectKind: 'catalogue', after: { counts: out.counts } }
  if (commandId) await auditCommand(tx, { ...row, commandId }, inputHash, out)
  else await audit(tx, { ...row, after: { ...row.after, inputHash } })
  return out
}

/** The whole catalogue as a bundle (HR readers): the import's format, so a bundle round-trips. */
export async function exportCatalogue(db: Db | Tx): Promise<Record<string, unknown>> {
  const [comps, tracks, policies, rubrics, skillList] = await Promise.all([
    listCompetencies(db),
    listTracks(db),
    listPolicies(db),
    db.select({ id: rubricVersions.id }).from(rubricVersions).where(eq(rubricVersions.state, 'approved')).orderBy(desc(rubricVersions.approvedAt)).limit(1),
    approvedSkillsForExport(db),
  ])
  const rubric = rubrics[0] ? await rubricDetail(db, rubrics[0].id, true) : null
  return {
    competencies: comps.map(({ id: _id, ...c }) => c),
    tracks: tracks.map(({ id: _id, ...t }) => t),
    ...(rubric ? { rubric: { label: rubric.label, requirements: rubric.requirements, criteria: rubric.criteria, thresholds: rubric.thresholds } } : {}),
    ...(policies[0] ? { policy: { label: policies[0].label, rules: policies[0].rules } } : {}),
    skills: skillList,
  }
}
