import type { CertBasis, CertPolicyRules, CertStatus, CertSummary, Certification, CertificationInput, LegacyResult, Me } from '@yoda/shared'
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import { HttpError, invalidState, notFound } from '../auth/plugin.js'
import { credentialCooling } from '../auth/credential-cooling.js'
import type { Db, Tx } from '../db/client.js'
import { careerTracks, certPolicies, certificationReverifications, certificationRevocations, certifications, hrAudit, hrGrants, legacyResults, rubricVersions, staffProfiles } from '../db/schema.js'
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
 * - verified, but the record is now linked to who recorded or verified it and no other HR admin has looked again for
 *   that person (G1): `needs_reverification`;
 * - a conditional pass: `conditional`;
 * - an expiry passed: `expired`; an expiry ahead: `current`;
 * - no expiry: `continuing`, or `renewal_due` when the policy renews on a major update and one happened after it took
 *   effect (each approved rubric version counts as a major update).
 */
export function certStatus(c: CertFacts, o: { on: string; renewOnMajorUpdate: boolean; majorUpdates: readonly string[]; needsReverification?: boolean }): CertStatus {
  if (!c.verified) return 'pending_verification'
  if (o.needsReverification) return 'needs_reverification'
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

/**
 * Whether a certification is about the person who recorded or verified it, as the record is linked now (G1), and
 * no other HR admin has re-verified it for that person. Such a certification does not count: linking a record never
 * turns a self-recorded certification into a counted one.
 */
export function needsReverification(c: { createdBy: string; verifiedBy: string | null }, personId: string | null, reverifiedFor: ReadonlySet<string>): boolean {
  if (!personId || (c.createdBy !== personId && c.verifiedBy !== personId)) return false
  return !reverifiedFor.has(personId)
}

/** Every certification of these people (but those a correction revoked), with their status today, oldest first. */
export async function certificationsOf(db: Db | Tx, staffIds: string[], on = today()): Promise<Map<string, Certification[]>> {
  const out = new Map<string, Certification[]>(staffIds.map((id) => [id, []]))
  if (!staffIds.length) return out
  const [rows, ctx] = await Promise.all([
    db
      .select({ c: certifications, trackCode: careerTracks.code, trackName: careerTracks.nameTh, personId: staffProfiles.personId })
      .from(certifications)
      .innerJoin(careerTracks, eq(careerTracks.id, certifications.trackId))
      .innerJoin(staffProfiles, eq(staffProfiles.id, certifications.staffId))
      // A certification a correction took back (phase 5) no longer counts, nor shows.
      .where(and(inArray(certifications.staffId, staffIds), sql`not exists (select 1 from ${certificationRevocations} r where r.certification_id = ${certifications.id})`))
      .orderBy(asc(certifications.effectiveFrom), asc(certifications.createdAt)),
    policyContext(db),
  ])
  // Re-verifications only matter for a certification recorded or verified by the person linked now.
  const tainted = rows.filter((x) => x.personId && (x.c.createdBy === x.personId || x.c.verifiedBy === x.personId)).map((x) => x.c.id)
  const reverified = new Map<string, Set<string>>()
  if (tainted.length) {
    const rv = await db.select({ certificationId: certificationReverifications.certificationId, personId: certificationReverifications.personId }).from(certificationReverifications).where(inArray(certificationReverifications.certificationId, tainted))
    for (const x of rv) reverified.set(x.certificationId, (reverified.get(x.certificationId) ?? new Set()).add(x.personId))
  }
  for (const { c, trackCode, trackName, personId } of rows) {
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
      selfVerified: c.selfVerified,
      status: certStatus(c, {
        on,
        renewOnMajorUpdate: !!rules?.renewOnMajorUpdate,
        majorUpdates: ctx.majorUpdates,
        needsReverification: needsReverification(c, personId, reverified.get(c.id) ?? new Set()),
      }),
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
  // Nobody records their own certification (security review of 1.75.0, M1), nor one for a record once linked to them.
  if (await aboutMe(tx, me, staff)) throw selfCertification()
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
      subjectPersonId: staff.personId,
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

/** The fewest characters of the reason a lone HR admin gives when verifying their own entry (L-a). */
export const SELF_VERIFY_REASON_MIN = 10
/** How long another HR admin's grant still counts after it is revoked, for the lone-admin exception (L-a). */
const LONE_ADMIN_DAYS = 30

/**
 * Whether a staff record is, or ever was, the caller's (security re-check of 1.75.0, M1-bis): linked to them now, linked
 * to them when the certification was recorded (`subjectPersonId`), or named with them in any access-history row about
 * the record (every link, unlink, claim and change carries the account linked then). Unlinking one's own record does
 * not make it someone else's.
 */
export async function aboutMe(tx: Db | Tx, me: Me, staff: { id: string; personId: string | null }, cert?: { subjectPersonId: string | null }): Promise<boolean> {
  if (staff.personId === me.id || cert?.subjectPersonId === me.id) return true
  const [hit] = await tx
    .select({ id: hrAudit.id })
    .from(hrAudit)
    .where(and(eq(hrAudit.subjectStaffId, staff.id), eq(hrAudit.subjectPersonId, me.id)))
    .limit(1)
  return !!hit
}

/**
 * An HR admin verifies an imported or entered certification: from then on its level counts. Never undone. Four eyes
 * (security review of 1.75.0, M1): never about oneself (now or ever), and by someone other than who recorded or
 * imported it. The one exception is an installation with a single HR admin, where no other HR admin grant was active
 * in the last 30 days (so revoking the others first does not make one): it needs a reason of at least 10 characters,
 * and the row and the audit are marked selfVerified.
 */
export async function verifyCertification(tx: Tx, me: Me, id: string, reason: string): Promise<void> {
  const [row] = await tx.select().from(certifications).where(eq(certifications.id, id)).for('update')
  if (!row) throw notFound()
  const [staff] = await tx.select().from(staffProfiles).where(eq(staffProfiles.id, row.staffId))
  if (!staff || (await aboutMe(tx, me, staff, row))) throw selfCertification()
  if (row.verified) throw invalidState('already_verified')
  // Not the second pair of eyes while an administrator set this sign-in within 7 days (1.104.0 re-review 2, N1): the
  // administrator who typed the password could be verifying their own entry.
  if (await credentialCooling(tx, me.id)) throw new HttpError(403, { error: 'four_eyes', reason: 'credential_cooling' })
  const selfVerified = row.createdBy === me.id
  if (selfVerified) {
    const [other] = await tx
      .select({ id: hrGrants.id })
      .from(hrGrants)
      .where(
        and(
          eq(hrGrants.grant, 'hr_admin'),
          ne(hrGrants.personId, me.id),
          or(isNull(hrGrants.revokedAt), gt(hrGrants.revokedAt, sql`now() - make_interval(days => ${LONE_ADMIN_DAYS})`)),
        ),
      )
      .limit(1)
    if (other) throw new HttpError(403, { error: 'four_eyes' })
    if (!reason.trim()) throw invalidState('reason_required')
    if (reason.trim().length < SELF_VERIFY_REASON_MIN) throw invalidState('reason_too_short')
  }
  // Verifying, by someone else, a certification its own person recorded is also the second look G1 asks for.
  const forLinked = !!staff.personId && row.createdBy === staff.personId
  if (forLinked && !reason.trim()) throw invalidState('reason_required')
  await tx
    .update(certifications)
    .set({ verified: true, verifiedBy: me.id, verifiedAt: new Date(), selfVerified })
    .where(and(eq(certifications.id, id), eq(certifications.verified, false)))
  if (forLinked) await tx.insert(certificationReverifications).values({ certificationId: id, personId: staff.personId!, verifiedBy: me.id, reason })
  await audit(tx, { actorId: me.id, action: 'cert_verify', objectKind: 'certification', objectId: id, subjectStaffId: row.staffId, subjectPersonId: staff?.personId ?? null, subjectName: staff?.displayName ?? null, reason, before: { verified: false }, after: { verified: true, ...(selfVerified ? { selfVerified: true } : {}) } })
}

/**
 * Another HR admin looks again at a verified certification whose record is now linked to who recorded or verified it
 * (security re-check 3 of 1.75.0, G1): a new fact (`certification_reverifications`, append-only), after which it
 * counts again for that person. Never by the person it is about, nor by who recorded it or first verified it; a reason
 * is required.
 */
export async function reverifyCertification(tx: Tx, me: Me, id: string, reason: string): Promise<void> {
  const [row] = await tx.select().from(certifications).where(eq(certifications.id, id)).for('update')
  if (!row) throw notFound()
  const [staff] = await tx.select().from(staffProfiles).where(eq(staffProfiles.id, row.staffId))
  if (!staff || (await aboutMe(tx, me, staff, row))) throw selfCertification()
  if (!row.verified) throw invalidState('not_verified')
  const personId = staff.personId
  const [done] = personId
    ? await tx
        .select({ id: certificationReverifications.id })
        .from(certificationReverifications)
        .where(and(eq(certificationReverifications.certificationId, id), eq(certificationReverifications.personId, personId)))
    : []
  if (!personId || !needsReverification(row, personId, new Set(done ? [personId] : []))) throw invalidState(done ? 'already_verified' : 'not_needed')
  // Nor by who recorded it or verified it the first time: a second look is someone else's (1.75.0 review).
  if (row.createdBy === me.id || row.verifiedBy === me.id) throw new HttpError(403, { error: 'four_eyes' })
  if (await credentialCooling(tx, me.id)) throw new HttpError(403, { error: 'four_eyes', reason: 'credential_cooling' })
  if (!reason.trim()) throw invalidState('reason_required')
  await tx.insert(certificationReverifications).values({ certificationId: id, personId, verifiedBy: me.id, reason })
  await audit(tx, { actorId: me.id, action: 'cert_reverify', objectKind: 'certification', objectId: id, subjectStaffId: staff.id, subjectPersonId: personId, subjectName: staff.displayName, reason, after: { reverified: true } })
}
