import {
  type HrAuditAction,
  type HrGrantKind,
  type Me,
  type OrgUnit,
  type ReportingLine,
  type StaffDetail,
  type StaffProfile,
  type StaffRef,
  type TeamMember,
} from '@yoda/shared'
import { and, asc, desc, eq, gte, inArray, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { departmentSettings, hrAudit, hrGrants, orgUnits, people, reportingLines, staffProfiles } from '../db/schema.js'
import { bangkokDate } from '../status/health.js'
import { addDays } from '../timesheet/service.js'

/**
 * บุคลากรและสมรรถนะ, phase 1: the staff directory (docs/design/staff-management-proposal.md §6.1, §7). Who may see
 * what is decided here, never by the browser (§7.1):
 *
 * - every staff member reads their own record, lines and grants, and who read or changed them;
 * - a supervisor reads their current direct reports (today's lines, recomputed on every request);
 * - `hr_viewer` reads the whole directory, `hr_admin` reads and writes it; their reads of other people are audited;
 * - a Yoda administrator without a grant sees no HR data (D4); they may hand out HR grants (audited);
 * - requesters, and staff with no record and no grant, get 404.
 */

type ProfileRow = typeof staffProfiles.$inferSelect
type UnitRow = typeof orgUnits.$inferSelect

export const today = (): string => bangkokDate()

export async function staffModuleOn(db: Db | Tx): Promise<boolean> {
  const [row] = await db.select({ on: departmentSettings.staffModule }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  return row?.on ?? false
}

/** What the signed-in person may do in the directory. */
export type HrAccess = {
  me: Me
  module: boolean
  grants: Set<HrGrantKind>
  /** The person's own staff record, if any. */
  profile: ProfileRow | null
  hrAdmin: boolean
  /** May read the whole directory: an HR admin or HR viewer. */
  hrReader: boolean
}

export async function activeGrants(db: Db | Tx, personId: string): Promise<Set<HrGrantKind>> {
  const rows = await db
    .select({ grant: hrGrants.grant })
    .from(hrGrants)
    .where(and(eq(hrGrants.personId, personId), isNull(hrGrants.revokedAt)))
  return new Set(rows.map((r) => r.grant as HrGrantKind))
}

export async function hrAccess(db: Db | Tx, me: Me): Promise<HrAccess> {
  const [module, grants, [profile]] = await Promise.all([
    staffModuleOn(db),
    activeGrants(db, me.id),
    db.select().from(staffProfiles).where(eq(staffProfiles.personId, me.id)),
  ])
  const hrAdmin = grants.has('hr_admin')
  return { me, module, grants, profile: profile ?? null, hrAdmin, hrReader: hrAdmin || grants.has('hr_viewer') }
}

/**
 * The gate of every /hr route but /hr/me and the grants: module on, a staff member, and (unless `allowUnenrolled`)
 * a staff record or an HR grant. Anything else is 404, so the module's existence leaks nothing to requesters.
 */
export async function hrGate(db: Db, me: Me): Promise<HrAccess> {
  if (!me.isStaff) throw notFound()
  const a = await hrAccess(db, me)
  if (!a.module) throw notFound()
  if (!a.profile && !a.hrReader) throw notFound()
  return a
}

export function requireHrReader(a: HrAccess): void {
  if (!a.hrReader) throw forbidden()
}

export function requireHrAdmin(a: HrAccess): void {
  if (!a.hrAdmin) throw forbidden()
}

// ---- audit ----

export type AuditInput = {
  actorId: string | null
  action: HrAuditAction
  objectKind: string
  objectId?: string | null
  subjectStaffId?: string | null
  subjectPersonId?: string | null
  subjectName?: string | null
  reason?: string
  before?: Record<string, unknown> | null
  after?: Record<string, unknown> | null
  commandId?: string | null
}

export async function audit(db: Db | Tx, rows: AuditInput | AuditInput[]): Promise<void> {
  const list = Array.isArray(rows) ? rows : [rows]
  if (!list.length) return
  await db.insert(hrAudit).values(
    list.map((r) => ({
      actorId: r.actorId,
      action: r.action,
      objectKind: r.objectKind,
      objectId: r.objectId ?? null,
      subjectStaffId: r.subjectStaffId ?? null,
      subjectPersonId: r.subjectPersonId ?? null,
      subjectName: r.subjectName ?? null,
      reason: r.reason ?? '',
      before: r.before ?? null,
      after: r.after ?? null,
      commandId: r.commandId ?? null,
    })),
  )
}

/** The fields of a record the audit keeps (an allow-list: nothing else ever lands in before/after). */
export function auditFields(p: ProfileRow): Record<string, unknown> {
  return {
    employeeId: p.employeeId,
    name: p.displayName,
    position: p.position,
    unitId: p.orgUnitId,
    employment: p.employment,
    leftOn: p.leftOn,
    personId: p.personId,
  }
}

/** Audit rows for reads of other people's records by an HR reader (`view`, `view_list`, `export`). */
export async function auditReads(db: Db, a: HrAccess, action: 'view' | 'view_list' | 'export', subjects: { id: string; personId: string | null; displayName: string }[], objectKind = 'staff'): Promise<void> {
  const others = subjects.filter((s) => s.personId !== a.me.id)
  await audit(
    db,
    others.map((s) => ({ actorId: a.me.id, action, objectKind, objectId: s.id, subjectStaffId: s.id, subjectPersonId: s.personId, subjectName: s.displayName })),
  )
}

// ---- reading ----

/** Lines valid on `date` and not revoked. */
const currentOn = (date: string): SQL =>
  and(isNull(reportingLines.revokedAt), lte(reportingLines.validFrom, date), or(isNull(reportingLines.validTo), gte(reportingLines.validTo, date)))!

/** The staff records a supervisor directly leads today. */
export async function teamOf(db: Db | Tx, supervisorStaffId: string, date = today()): Promise<{ staffId: string; since: string }[]> {
  return db
    .select({ staffId: reportingLines.staffId, since: reportingLines.validFrom })
    .from(reportingLines)
    .where(and(eq(reportingLines.supervisorId, supervisorStaffId), currentOn(date)))
}

/** Whether `supervisorStaffId` directly leads `staffId` today. */
export async function leadsToday(db: Db | Tx, supervisorStaffId: string, staffId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: reportingLines.id })
    .from(reportingLines)
    .where(and(eq(reportingLines.supervisorId, supervisorStaffId), eq(reportingLines.staffId, staffId), currentOn(today())))
    .limit(1)
  return !!row
}

type Names = Map<string, { name: string; username: string | null }>

async function namesOf(db: Db | Tx, rows: ProfileRow[]): Promise<Names> {
  const personIds = rows.map((r) => r.personId).filter((x): x is string => !!x)
  const linked = personIds.length
    ? await db.select({ id: people.id, name: people.displayName, username: people.username }).from(people).where(inArray(people.id, personIds))
    : []
  const byPerson = new Map(linked.map((p) => [p.id, p]))
  return new Map(
    rows.map((r) => {
      const p = r.personId ? byPerson.get(r.personId) : undefined
      return [r.id, { name: p?.name ?? r.displayName, username: p?.username ?? null }]
    }),
  )
}

export const toUnit = (u: UnitRow): OrgUnit => ({ id: u.id, parentId: u.parentId, code: u.code, nameTh: u.nameTh, nameEn: u.nameEn, activeTo: u.activeTo })

/** Records as readers see them: the linked account's name, the unit, today's supervisor and the grants. */
export async function profilesOut(db: Db | Tx, rows: ProfileRow[]): Promise<StaffProfile[]> {
  if (!rows.length) return []
  const ids = rows.map((r) => r.id)
  const date = today()
  const lines = await db
    .select({ staffId: reportingLines.staffId, supervisorId: reportingLines.supervisorId, since: reportingLines.validFrom })
    .from(reportingLines)
    .where(and(inArray(reportingLines.staffId, ids), currentOn(date)))
  const supIds = [...new Set(lines.map((l) => l.supervisorId))]
  const sups = supIds.length ? await db.select().from(staffProfiles).where(inArray(staffProfiles.id, supIds)) : []
  const unitIds = [...new Set(rows.map((r) => r.orgUnitId).filter((x): x is string => !!x))]
  const units = unitIds.length ? await db.select().from(orgUnits).where(inArray(orgUnits.id, unitIds)) : []
  const personIds = rows.map((r) => r.personId).filter((x): x is string => !!x)
  const grants = personIds.length
    ? await db.select({ personId: hrGrants.personId, grant: hrGrants.grant }).from(hrGrants).where(and(inArray(hrGrants.personId, personIds), isNull(hrGrants.revokedAt)))
    : []
  const names = await namesOf(db, [...rows, ...sups])
  const supById = new Map(sups.map((s) => [s.id, s]))
  const unitById = new Map(units.map((u) => [u.id, u]))
  return rows.map((r) => {
    const line = lines.find((l) => l.staffId === r.id)
    const sup = line ? supById.get(line.supervisorId) : undefined
    const unit = r.orgUnitId ? unitById.get(r.orgUnitId) : undefined
    return {
      id: r.id,
      personId: r.personId,
      name: names.get(r.id)!.name,
      username: names.get(r.id)!.username,
      employeeId: r.employeeId,
      position: r.position,
      unit: unit ? toUnit(unit) : null,
      employment: r.employment as StaffProfile['employment'],
      leftOn: r.leftOn,
      source: r.source as StaffProfile['source'],
      supervisor: sup ? refOf(sup, names) : null,
      supervisorSince: line?.since ?? null,
      grants: grants.filter((g) => g.personId === r.personId).map((g) => g.grant as HrGrantKind),
      version: r.version,
    }
  })
}

const refOf = (p: ProfileRow, names: Names): StaffRef => ({ staffId: p.id, personId: p.personId, name: names.get(p.id)?.name ?? p.displayName, employeeId: p.employeeId })

export async function profileById(db: Db | Tx, id: string): Promise<ProfileRow | null> {
  const [row] = await db.select().from(staffProfiles).where(eq(staffProfiles.id, id))
  return row ?? null
}

/** Every line of a staff member (as staff), newest first. */
export async function linesOf(db: Db | Tx, staffId: string): Promise<ReportingLine[]> {
  const rows = await db.select().from(reportingLines).where(eq(reportingLines.staffId, staffId)).orderBy(desc(reportingLines.validFrom), desc(reportingLines.createdAt))
  return linesOut(db, rows)
}

async function linesOut(db: Db | Tx, rows: (typeof reportingLines.$inferSelect)[]): Promise<ReportingLine[]> {
  if (!rows.length) return []
  const ids = [...new Set(rows.flatMap((r) => [r.staffId, r.supervisorId]))]
  const profiles = await db.select().from(staffProfiles).where(inArray(staffProfiles.id, ids))
  const names = await namesOf(db, profiles)
  const byId = new Map(profiles.map((p) => [p.id, p]))
  const date = today()
  return rows.map((r) => ({
    id: r.id,
    staff: refOf(byId.get(r.staffId)!, names),
    supervisor: refOf(byId.get(r.supervisorId)!, names),
    validFrom: r.validFrom,
    validTo: r.validTo,
    revokedAt: r.revokedAt?.toISOString() ?? null,
    reason: r.reason,
    current: !r.revokedAt && r.validFrom <= date && (r.validTo === null || r.validTo >= date),
  }))
}

export async function detailOf(db: Db | Tx, row: ProfileRow): Promise<StaffDetail> {
  const [p] = await profilesOut(db, [row])
  return { ...p!, lines: await linesOf(db, row.id) }
}

export async function teamMembers(db: Db | Tx, supervisorStaffId: string): Promise<TeamMember[]> {
  const team = await teamOf(db, supervisorStaffId)
  if (!team.length) return []
  const rows = await db.select().from(staffProfiles).where(inArray(staffProfiles.id, team.map((t) => t.staffId)))
  const out = await profilesOut(db, rows)
  return out
    .map((p) => ({
      staffId: p.id,
      personId: p.personId,
      name: p.name,
      employeeId: p.employeeId,
      position: p.position,
      unit: p.unit?.nameTh ?? null,
      since: team.find((t) => t.staffId === p.id)!.since,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'th'))
}

export async function allProfiles(db: Db | Tx): Promise<ProfileRow[]> {
  return db.select().from(staffProfiles).orderBy(asc(staffProfiles.displayName))
}

export async function hrAdminNames(db: Db | Tx): Promise<string[]> {
  const rows = await db
    .select({ name: people.displayName })
    .from(hrGrants)
    .innerJoin(people, eq(people.id, hrGrants.personId))
    .where(and(eq(hrGrants.grant, 'hr_admin'), isNull(hrGrants.revokedAt)))
    .orderBy(asc(people.displayName))
  return rows.map((r) => r.name)
}

// ---- linking (D6) ----

/**
 * Links the signed-in person to the unlinked record carrying their directory `employee_id` claim. A record already
 * linked to someone else, or a person already linked, is left alone (an HR admin sorts that out). Audited as the
 * directory's doing (no actor).
 */
export async function linkByClaim(db: Db, me: Me, claim: string | null): Promise<void> {
  if (!claim) return
  await db.transaction(async (tx) => {
    const [mine] = await tx.select({ id: staffProfiles.id }).from(staffProfiles).where(eq(staffProfiles.personId, me.id))
    if (mine) return
    const [row] = await tx
      .update(staffProfiles)
      .set({ personId: me.id, version: sql`${staffProfiles.version} + 1`, updatedAt: sql`now()` })
      .where(and(eq(staffProfiles.employeeId, claim), isNull(staffProfiles.personId)))
      .returning()
    if (!row) return
    await audit(tx, {
      actorId: null,
      action: 'link',
      objectKind: 'staff',
      objectId: row.id,
      subjectStaffId: row.id,
      subjectPersonId: me.id,
      subjectName: me.displayName,
      reason: 'directory employee_id claim',
      before: { personId: null },
      after: { personId: me.id },
    })
  })
}

// ---- writing ----

export const versionConflict = (version: number) => new HttpError(409, { error: 'version_conflict', version })

/** Serializes directory writes (lines and links): overlap and cycle checks read, then write. */
export const lockDirectory = (tx: Tx) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('hr:directory'))`)

/** A staff member's supervisor on `date` (a non-revoked line covering it), or null. */
async function supervisorOn(tx: Db | Tx, staffId: string, date: string): Promise<string | null> {
  const [row] = await tx
    .select({ supervisorId: reportingLines.supervisorId })
    .from(reportingLines)
    .where(and(eq(reportingLines.staffId, staffId), currentOn(date)))
    .limit(1)
  return row?.supervisorId ?? null
}

/**
 * Sets the direct supervisor of `staffId` from `validFrom` (null: none from then). The line covering that day ends the
 * day before (or is revoked when it starts on that day); a line starting later refuses (`line_overlap`); a chain that
 * would come back to the staff member refuses (`line_cycle`). Returns whether anything changed. Call inside a
 * transaction holding `lockDirectory`.
 */
export async function setSupervisor(
  tx: Tx,
  actorId: string,
  staff: ProfileRow,
  supervisorId: string | null,
  validFrom: string,
  reason: string,
): Promise<boolean> {
  if (supervisorId === staff.id) throw invalidState('line_self')
  const later = await tx
    .select({ id: reportingLines.id })
    .from(reportingLines)
    .where(and(eq(reportingLines.staffId, staff.id), isNull(reportingLines.revokedAt), sql`${reportingLines.validFrom} > ${validFrom}`))
    .limit(1)
  if (later.length) throw invalidState('line_overlap')
  const [cover] = await tx.select().from(reportingLines).where(and(eq(reportingLines.staffId, staff.id), currentOn(validFrom))).limit(1)
  if (cover && cover.supervisorId === supervisorId) return false
  if (!cover && supervisorId === null) return false
  let sup: ProfileRow | null = null
  if (supervisorId) {
    sup = await profileById(tx, supervisorId)
    if (!sup) throw notFound()
    if (sup.employment !== 'active') throw invalidState('supervisor_left')
    // No cycle: walk the new supervisor's chain on that day.
    const seen = new Set<string>([staff.id])
    for (let at: string | null = sup.id; at; at = await supervisorOn(tx, at, validFrom)) {
      if (seen.has(at)) throw invalidState('line_cycle')
      seen.add(at)
    }
  }
  const names = await namesOf(tx, [staff, ...(sup ? [sup] : [])])
  const subject = { subjectStaffId: staff.id, subjectPersonId: staff.personId, subjectName: names.get(staff.id)!.name }
  if (cover) {
    if (cover.validFrom >= validFrom) {
      await tx.update(reportingLines).set({ revokedAt: sql`now()` }).where(eq(reportingLines.id, cover.id))
      await audit(tx, { actorId, action: 'line_revoke', objectKind: 'line', objectId: cover.id, ...subject, reason, before: { supervisorId: cover.supervisorId, validFrom: cover.validFrom } })
    } else {
      const end = addDays(validFrom, -1)
      await tx.update(reportingLines).set({ validTo: end }).where(eq(reportingLines.id, cover.id))
      await audit(tx, { actorId, action: 'line_end', objectKind: 'line', objectId: cover.id, ...subject, reason, before: { validTo: cover.validTo }, after: { validTo: end } })
    }
  }
  if (sup) {
    const [line] = await tx
      .insert(reportingLines)
      .values({ staffId: staff.id, supervisorId: sup.id, validFrom, supersedesId: cover?.id ?? null, reason, createdBy: actorId })
      .returning({ id: reportingLines.id })
    await audit(tx, {
      actorId,
      action: 'line_add',
      objectKind: 'line',
      objectId: line!.id,
      ...subject,
      reason,
      after: { supervisorId: sup.id, supervisorName: names.get(sup.id)!.name, validFrom },
    })
  }
  return true
}

/** Ends every open line of a staff member who left (as staff and as supervisor) on `leftOn`. */
export async function endLinesOnLeaving(tx: Tx, actorId: string, staff: ProfileRow, leftOn: string, reason: string): Promise<void> {
  const open = await tx
    .select()
    .from(reportingLines)
    .where(
      and(
        or(eq(reportingLines.staffId, staff.id), eq(reportingLines.supervisorId, staff.id)),
        isNull(reportingLines.revokedAt),
        or(isNull(reportingLines.validTo), sql`${reportingLines.validTo} > ${leftOn}`),
      ),
    )
  for (const l of open) {
    const subjectId = l.staffId
    const subject = subjectId === staff.id ? staff : await profileById(tx, subjectId)
    if (l.validFrom > leftOn) {
      await tx.update(reportingLines).set({ revokedAt: sql`now()` }).where(eq(reportingLines.id, l.id))
      await audit(tx, { actorId, action: 'line_revoke', objectKind: 'line', objectId: l.id, subjectStaffId: subjectId, subjectPersonId: subject?.personId ?? null, subjectName: subject?.displayName ?? null, reason })
    } else {
      await tx.update(reportingLines).set({ validTo: leftOn }).where(eq(reportingLines.id, l.id))
      await audit(tx, { actorId, action: 'line_end', objectKind: 'line', objectId: l.id, subjectStaffId: subjectId, subjectPersonId: subject?.personId ?? null, subjectName: subject?.displayName ?? null, reason, before: { validTo: l.validTo }, after: { validTo: leftOn } })
    }
  }
}

/** A person may be linked to one record; a record to one person. Refuses a requester (staff only, D3). */
export async function checkLinkable(tx: Db | Tx, personId: string, exceptStaffId: string | null): Promise<void> {
  const [p] = await tx.select().from(people).where(eq(people.id, personId))
  if (!p) throw notFound()
  if (!(p.isAdmin || (p.staffOverride ?? p.lastSeenStaff))) throw new HttpError(422, { error: 'not_staff' })
  const [other] = await tx
    .select({ id: staffProfiles.id })
    .from(staffProfiles)
    .where(and(eq(staffProfiles.personId, personId), exceptStaffId ? ne(staffProfiles.id, exceptStaffId) : sql`true`))
  if (other) throw invalidState('person_linked')
}

export async function unitExists(tx: Db | Tx, unitId: string | null): Promise<void> {
  if (!unitId) return
  const [u] = await tx.select({ id: orgUnits.id }).from(orgUnits).where(eq(orgUnits.id, unitId))
  if (!u) throw invalidState('unknown_unit')
}

/** Staff members (by the last staff status seen) who signed in and have no record yet (D18). */
export async function unlinkedStaff(db: Db | Tx) {
  return db
    .select({ personId: people.id, name: people.displayName, username: people.username, lastSeenAt: people.lastSeenAt })
    .from(people)
    .leftJoin(staffProfiles, eq(staffProfiles.personId, people.id))
    .where(and(isNull(staffProfiles.id), or(eq(people.isAdmin, true), sql`coalesce(${people.staffOverride}, ${people.lastSeenStaff})`)))
    .orderBy(asc(people.displayName))
}
