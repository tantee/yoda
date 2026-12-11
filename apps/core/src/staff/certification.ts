import type { CertBasis, CertPolicyRules, CertStatus, CertSummary, Certification, CertificationInput, LegacyResult, Me } from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNotNull, isNull } from 'drizzle-orm'
import { HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { careerTracks, certPolicies, certifications, hrGrants, legacyResults, rubricVersions, staffProfiles } from '../db/schema.js'
import { auditCommand, hashOf, priorReceipt } from './competency.js'
import { audit, today } from './service.js'

/**
 * Certification status (proposal §2.1, §6.3, D10): derived from the facts (level, dates, basis, verified) and the
 * certification policy, never typed in. Pure rules first (tested as a table), then the queries.
 *
 * Fiscal years are Thai government years: FY 2027 runs 1 October 2026 to 30 September 2027 (Common Era numbers;
 * the portal shows Buddhist-era years).
 */

/** The fiscal year a date falls in. */
export function fiscalYearOf(date: string): number {
  const [y, m] = date.split('-').map(Number) as [number, number]
  return m >= 10 ? y + 1 : y
}

/** The last day of a fiscal year. */
export const fiscalYearEnd = (fy: number): string => `${fy}-09-30`

/**
 * When a certification at `level` taking effect on `effectiveFrom` expires under `rules`: the end of the fiscal year
 * `validityYears` later (two years from FY 2028: 30 September 2029), or null (continuing) when the level has none.
 */
export function expiryFor(effectiveFrom: string, level: number, rules: Pick<CertPolicyRules, 'validityYears'> | null): string | null {
  const years = rules?.validityYears[String(level) as '1' | '2' | '3' | '4'] ?? null
  if (!years) return null
  return fiscalYearEnd(fiscalYearOf(effectiveFrom) + years - 1)
}

export type CertFacts = { effectiveFrom: string; expiresOn: string | null; conditional: boolean; verified: boolean }

/**
 * A certification's status on `on`:
 * - not verified yet (imported or entered): `pending_verification`;
 * - a conditional pass: `conditional`;
 * - an expiry passed: `expired`; an expiry ahead: `current`;
 * - no expiry: `continuing`, or `renewal_due` when the policy renews on a major update and one happened after it took
 *   effect (each approved rubric version counts as a major update).
 */
export function certStatus(c: CertFacts, o: { on: string; renewOnMajorUpdate: boolean; majorUpdates: readonly string[] }): CertStatus {
  if (!c.verified) return 'pending_verification'
  if (c.conditional) return 'conditional'
  if (c.expiresOn) return c.expiresOn < o.on ? 'expired' : 'current'
  if (o.renewOnMajorUpdate && o.majorUpdates.some((d) => d > c.effectiveFrom)) return 'renewal_due'
  return 'continuing'
}

/** Statuses whose level counts as the person's current level. */
const COUNTS: readonly CertStatus[] = ['current', 'continuing', 'renewal_due', 'conditional']

/**
 * A person's standing in one track (or, with no track, their latest certification): the latest certification of it
 * by effective date. None: `not_certified`. Its level counts only when its status does (an expired or unverified one
 * leaves the level unknown).
 */
export function summaryOf(certs: readonly Certification[], trackId: string | null): CertSummary {
  const mine = certs.filter((c) => !trackId || c.trackId === trackId).sort((a, b) => (a.effectiveFrom === b.effectiveFrom ? b.createdAt.localeCompare(a.createdAt) : b.effectiveFrom.localeCompare(a.effectiveFrom)))
  const c = mine[0]
  if (!c) return { trackId, trackCode: null, level: null, status: 'not_certified', expiresOn: null }
  return { trackId: c.trackId, trackCode: c.trackCode, level: COUNTS.includes(c.status) ? c.level : null, status: c.status, expiresOn: c.expiresOn }
}

// ---- queries ----

type PolicyCtx = { rules: Map<string, CertPolicyRules>; latest: CertPolicyRules | null; majorUpdates: string[] }

async function policyContext(db: Db | Tx): Promise<PolicyCtx> {
  const [policies, rubrics] = await Promise.all([
    db.select({ id: certPolicies.id, rules: certPolicies.rules }).from(certPolicies).orderBy(desc(certPolicies.version)),
    db.select({ approvedAt: rubricVersions.approvedAt }).from(rubricVersions).where(isNotNull(rubricVersions.approvedAt)),
  ])
  return {
    rules: new Map(policies.map((p) => [p.id, p.rules])),
    latest: policies[0]?.rules ?? null,
    // The Bangkok date of each approval (a major update).
    majorUpdates: rubrics.map((r) => new Date(r.approvedAt!.getTime() + 7 * 3_600_000).toISOString().slice(0, 10)),
  }
}

/** The latest certification policy's rules (the default for new certifications). */
export async function latestPolicy(db: Db | Tx): Promise<{ id: string; rules: CertPolicyRules } | null> {
  const [p] = await db.select({ id: certPolicies.id, rules: certPolicies.rules }).from(certPolicies).orderBy(desc(certPolicies.version)).limit(1)
  return p ?? null
}

/** Every certification of these people, with their status today, oldest first. */
export async function certificationsOf(db: Db | Tx, staffIds: string[], on = today()): Promise<Map<string, Certification[]>> {
  const out = new Map<string, Certification[]>(staffIds.map((id) => [id, []]))
  if (!staffIds.length) return out
  const [rows, ctx] = await Promise.all([
    db
      .select({ c: certifications, trackCode: careerTracks.code, trackName: careerTracks.nameTh })
      .from(certifications)
      .innerJoin(careerTracks, eq(careerTracks.id, certifications.trackId))
      .where(inArray(certifications.staffId, staffIds))
      .orderBy(asc(certifications.effectiveFrom), asc(certifications.createdAt)),
    policyContext(db),
  ])
  for (const { c, trackCode, trackName } of rows) {
    const rules = (c.policyId ? ctx.rules.get(c.policyId) : null) ?? ctx.latest
    out.get(c.staffId)!.push({
      id: c.id,
      trackId: c.trackId,
      trackCode,
      trackName,
      level: c.level,
      effectiveFrom: c.effectiveFrom,
      expiresOn: c.expiresOn,
      basis: c.basis as CertBasis,
      conditional: c.conditional,
      verified: c.verified,
      status: certStatus(c, { on, renewOnMajorUpdate: !!rules?.renewOnMajorUpdate, majorUpdates: ctx.majorUpdates }),
      createdAt: c.createdAt.toISOString(),
    })
  }
  return out
}

export async function legacyResultsOf(db: Db | Tx, staffId: string): Promise<LegacyResult[]> {
  const rows = await db
    .select({ r: legacyResults, trackCode: careerTracks.code })
    .from(legacyResults)
    .leftJoin(careerTracks, eq(careerTracks.id, legacyResults.trackId))
    .where(eq(legacyResults.staffId, staffId))
    .orderBy(asc(legacyResults.examDate), asc(legacyResults.createdAt))
  return rows.map(({ r, trackCode }) => ({
    id: r.id,
    trackCode: trackCode ?? null,
    requestedLevel: r.requestedLevel,
    resultLevel: r.resultLevel,
    score: r.score === null ? null : Number(r.score),
    examDate: r.examDate,
    documentStatus: r.documentStatus,
    conditional: r.conditional,
  }))
}

/**
 * HR admins record a certification by hand (`exam` or `maintained`, with a reason) until phase 5 publishes results.
 * It starts unverified, like an imported one: a second look (verify) makes it count.
 */
export async function createCertification(tx: Tx, me: Me, input: CertificationInput): Promise<Certification> {
  const inputHash = hashOf({ op: 'cert', ...input, commandId: undefined })
  const prior = await priorReceipt<{ id: string }>(tx, me, input.commandId, inputHash)
  const done = async (id: string) => (await certificationsOf(tx, [input.staffId])).get(input.staffId)!.find((c) => c.id === id)!
  if (prior) return done(prior.id)
  const [staff] = await tx.select().from(staffProfiles).where(eq(staffProfiles.id, input.staffId))
  const [track] = await tx.select().from(careerTracks).where(eq(careerTracks.id, input.trackId))
  if (!staff || !track) throw notFound()
  // Nobody records their own certification (security review of 1.75.0, M1).
  if (staff.personId === me.id) throw selfCertification()
  if (input.level > track.maxLevel) throw invalidState('above_track_max')
  const policy = await latestPolicy(tx)
  const expiresOn = input.expiresOn === undefined ? expiryFor(input.effectiveFrom, input.level, policy?.rules ?? null) : input.expiresOn
  if (expiresOn && expiresOn < input.effectiveFrom) throw invalidState('bad_dates')
  const [row] = await tx
    .insert(certifications)
    .values({
      staffId: staff.id,
      trackId: track.id,
      level: input.level,
      effectiveFrom: input.effectiveFrom,
      expiresOn,
      basis: input.basis,
      conditional: input.conditional,
      policyId: policy?.id ?? null,
      reason: input.reason,
      createdBy: me.id,
    })
    .returning()
  const fields = { track: track.code, level: row!.level, effectiveFrom: row!.effectiveFrom, expiresOn: row!.expiresOn, basis: row!.basis, conditional: row!.conditional }
  await auditCommand(
    tx,
    { actorId: me.id, action: 'cert_create', objectKind: 'certification', objectId: row!.id, subjectStaffId: staff.id, subjectPersonId: staff.personId, subjectName: staff.displayName, reason: input.reason, after: fields, commandId: input.commandId },
    inputHash,
    { id: row!.id },
  )
  return done(row!.id)
}

/** A certification about oneself: never recorded or verified by the person it is about (M1). */
export const selfCertification = () => new HttpError(403, { error: 'self_certification' })

/**
 * An HR admin verifies an imported or entered certification: from then on its level counts. Never undone. Four eyes
 * (security review of 1.75.0, M1): never about oneself, and by someone other than who recorded or imported it, except
 * in a department with a single HR admin, where it needs a reason and the row and the audit are marked selfVerified.
 */
export async function verifyCertification(tx: Tx, me: Me, id: string, reason: string): Promise<void> {
  const [row] = await tx.select().from(certifications).where(eq(certifications.id, id)).for('update')
  if (!row) throw notFound()
  const [staff] = await tx.select().from(staffProfiles).where(eq(staffProfiles.id, row.staffId))
  if (staff?.personId === me.id) throw selfCertification()
  if (row.verified) throw invalidState('already_verified')
  const selfVerified = row.createdBy === me.id
  if (selfVerified) {
    const admins = await tx
      .select({ personId: hrGrants.personId })
      .from(hrGrants)
      .where(and(eq(hrGrants.grant, 'hr_admin'), isNull(hrGrants.revokedAt)))
    if (new Set(admins.map((a) => a.personId)).size > 1) throw new HttpError(403, { error: 'four_eyes' })
    if (!reason.trim()) throw invalidState('reason_required')
  }
  await tx
    .update(certifications)
    .set({ verified: true, verifiedBy: me.id, verifiedAt: new Date(), selfVerified })
    .where(and(eq(certifications.id, id), eq(certifications.verified, false)))
  await audit(tx, { actorId: me.id, action: 'cert_verify', objectKind: 'certification', objectId: id, subjectStaffId: row.staffId, subjectPersonId: staff?.personId ?? null, subjectName: staff?.displayName ?? null, reason, before: { verified: false }, after: { verified: true, ...(selfVerified ? { selfVerified: true } : {}) } })
}
