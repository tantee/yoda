import {
  type HrAuditAction,
  type HrGrantKind,
  type Me,
  type OrgUnit,
  type OrgUnitInput,
  type ReportingLine,
  type StaffDetail,
  type StaffProfile,
  type StaffRef,
  type TeamMember,
} from '@yoda/shared'
import { and, asc, desc, eq, gte, inArray, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { certifications, departmentSettings, hrAudit, hrGrants, orgUnits, people, reportingLines, staffProfiles } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import { bangkokDate } from '../status/health.js'
import { addDays } from '../timesheet/service.js'
import { runWork, type WorkCtx, type WorkDeps } from '../work/context.js'

/**
 * บุคลากรและสมรรถนะ, phase 1: the staff directory (docs/design/staff-management-proposal.md §6.1, §7). Who may see
 * what is decided here, never by the browser (§7.1):
 *
 * - every staff member reads their own record, lines and grants, and who read or changed them;
 * - a supervisor reads their current direct reports (today's lines, recomputed on every request);
 * - `hr_viewer` reads the whole directory, `hr_admin` reads and writes it; their reads of other people are audited;
 * - a Yoda administrator without a grant sees no HR data (D4); while no HR admin is active they may name the first
 *   one (themselves included), after that only HR admins grant and revoke, never to themselves (routes/staff.ts);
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
  /** The career-track groups the person reviews and examines as a committee member (phase 5): scoped, never all. */
  committeeGroups: Set<string>
}

export async function activeGrants(db: Db | Tx, personId: string): Promise<Set<HrGrantKind>> {
  const rows = await db
    .select({ grant: hrGrants.grant })
    .from(hrGrants)
    .where(and(eq(hrGrants.personId, personId), isNull(hrGrants.revokedAt)))
  return new Set(rows.map((r) => r.grant as HrGrantKind))
}

export async function hrAccess(db: Db | Tx, me: Me): Promise<HrAccess> {
  const [module, grants, [profile], committee] = await Promise.all([
    staffModuleOn(db),
    activeGrants(db, me.id),
    db.select().from(staffProfiles).where(eq(staffProfiles.personId, me.id)),
    db
      .select({ scope: hrGrants.scope })
      .from(hrGrants)
      .where(and(eq(hrGrants.personId, me.id), eq(hrGrants.grant, 'committee'), isNull(hrGrants.revokedAt))),
  ])
  const hrAdmin = grants.has('hr_admin')
  const committeeGroups = new Set(committee.map((r) => r.scope).filter((x): x is string => !!x))
  return { me, module, grants, profile: profile ?? null, hrAdmin, hrReader: hrAdmin || grants.has('hr_viewer'), committeeGroups }
}

/**
 * The gate of every /hr route but /hr/me and the grants: module on, a staff member, and (unless `allowUnenrolled`)
 * a staff record or an HR grant. Anything else is 404, so the module's existence leaks nothing to requesters.
 */
export async function hrGate(db: Db, me: Me): Promise<HrAccess> {
  if (!me.isStaff) throw notFound()
  const a = await hrAccess(db, me)
  if (!a.module) throw notFound()
  if (!a.profile && !a.hrReader && !a.committeeGroups.size) throw notFound()
  return a
}

export function requireHrReader(a: HrAccess): void {
  if (!a.hrReader) throw forbidden()
}

export function requireHrAdmin(a: HrAccess): void {
  if (!a.hrAdmin) throw forbidden()
}

/** Whether any HR admin grant is active (the grants bootstrap, D4). */
export async function hrAdminExists(db: Db | Tx): Promise<boolean> {
  const [row] = await db.select({ id: hrGrants.id }).from(hrGrants).where(and(eq(hrGrants.grant, 'hr_admin'), isNull(hrGrants.revokedAt))).limit(1)
  return !!row
}

/**
 * Tells every active HR admin (feed, and email when they have it): grants, revokes, claim links. Inside the work's
 * own transaction, so a refused change tells nobody.
 */
export async function notifyHrAdmins(ctx: WorkCtx, n: { title: string; body: string; link: string; dedupeKey: string; kind?: 'security_alert' | 'action'; except?: string }): Promise<void> {
  const admins = await ctx.tx
    .select({ personId: hrGrants.personId })
    .from(hrGrants)
    .where(and(eq(hrGrants.grant, 'hr_admin'), isNull(hrGrants.revokedAt)))
  for (const { personId } of admins) {
    if (personId === n.except) continue
    await notify(ctx, { personId, kind: n.kind ?? 'security_alert', title: n.title, body: n.body, link: n.link, dedupeKey: `${n.dedupeKey}:${personId}` })
  }
}

export const GRANT_LABEL: Record<HrGrantKind, string> = { hr_admin: 'ผู้ดูแลข้อมูลบุคลากร', hr_viewer: 'ผู้อ่านทะเบียนบุคลากร', committee: 'กรรมการ' }

// ---- audit ----

export type AuditInput = {
  actorId: string | null
  action: HrAuditAction
  objectKind: string
  objectId?: string | null
  subjectStaffId?: string | null
  subjectPersonId?: string | null
  subjectName?: string | null
  /** A list read or export: every record shown (one row, L6). */
  subjectStaffIds?: string[]
  subjectPersonIds?: string[]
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
      subjectStaffIds: r.subjectStaffIds ?? [],
      subjectPersonIds: r.subjectPersonIds ?? [],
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

/**
 * The audit of a read of other people's records by an HR reader. One record (`view`): a row naming it. A list or
 * an export: one row naming every record shown in `subject_staff_ids` / `subject_person_ids` (L6), so a list read
 * is one write, not one per record. The reader's own record is left out.
 */
export async function auditReads(
  db: Db | Tx,
  a: { me: Me },
  action: 'view' | 'view_list' | 'export',
  subjects: { id: string; personId: string | null; displayName: string }[],
  objectKind = 'staff',
  after?: Record<string, unknown>,
): Promise<void> {
  const others = subjects.filter((s) => s.personId !== a.me.id)
  if (action === 'view') {
    await audit(db, others.map((s) => ({ actorId: a.me.id, action, objectKind, objectId: s.id, subjectStaffId: s.id, subjectPersonId: s.personId, subjectName: s.displayName })))
    return
  }
  await audit(db, {
    actorId: a.me.id,
    action,
    objectKind,
    subjectStaffIds: others.map((s) => s.id),
    subjectPersonIds: others.map((s) => s.personId).filter((x): x is string => !!x),
    after: { count: others.length, ...after },
  })
}

/**
 * The audit rows about a person (theirs to see, §7.2): rows naming their account, and rows naming their record
 * written while it was linked to them (L4), so what happened to the record before they held it stays HR's.
 */
export function auditOfPerson(personId: string, profile: ProfileRow | null): SQL {
  const byPerson = or(eq(hrAudit.subjectPersonId, personId), sql`${personId}::uuid = any(${hrAudit.subjectPersonIds})`)!
  if (!profile?.linkedAt) return byPerson
  const byRecord = and(
    or(eq(hrAudit.subjectStaffId, profile.id), sql`${profile.id}::uuid = any(${hrAudit.subjectStaffIds})`),
    gte(hrAudit.createdAt, profile.linkedAt),
  )!
  return or(byPerson, byRecord)!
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

export async function namesOf(db: Db | Tx, rows: ProfileRow[]): Promise<Names> {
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

/**
 * Records as readers see them: the linked account's name, the unit, today's supervisor and the grants. A held claim
 * (who signed in with the record's employee ID) is for HR admins only, who decide it: `showPending` (N4).
 */
export async function profilesOut(db: Db | Tx, rows: ProfileRow[], showPending = false): Promise<StaffProfile[]> {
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
  const pendingIds = rows.map((r) => (showPending ? r.pendingPersonId : null)).filter((x): x is string => !!x)
  const pending = pendingIds.length ? await db.select({ id: people.id, name: people.displayName, username: people.username }).from(people).where(inArray(people.id, pendingIds)) : []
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
      linkSource: r.personId ? ((r.linkSource ?? 'hr') as StaffProfile['linkSource']) : null,
      pendingLink: (() => {
        const p = showPending && r.pendingPersonId ? pending.find((x) => x.id === r.pendingPersonId) : undefined
        return p ? { personId: p.id, name: p.name, username: p.username } : null
      })(),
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

export async function detailOf(db: Db | Tx, row: ProfileRow, showPending = false): Promise<StaffDetail> {
  const [p] = await profilesOut(db, [row], showPending)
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

/** The columns a link (or unlink) sets: who linked, how, and since when (the person's own audit starts there, L4). */
export function linkSet(personId: string | null, source: 'claim' | 'hr' | 'import') {
  return personId ? { personId, linkSource: source, linkedAt: sql`now()`, pendingPersonId: null } : { personId: null, linkSource: null, linkedAt: null }
}

/**
 * Links the signed-in person to the unlinked record carrying their directory `employee_id` claim (D6). A record
 * already linked to someone else, or a person already linked (or waiting), is left alone (an HR admin sorts that
 * out). The claim is only as good as the directory's attribute (install.md: users view it, never edit it), so:
 *
 * - every claim link is audited as the directory's doing (no actor), marked in the directory (`link_source` claim),
 *   and told to the HR admins;
 * - a record that leads people today is not linked: the claim waits for an HR admin (`pending_person_id`), since the
 *   account would read the whole team's records at once.
 */
export async function linkByClaim(deps: WorkDeps, me: Me, claim: string | null): Promise<void> {
  if (!claim) return
  // Most calls have nothing to do: look before taking the directory lock.
  const [open] = await deps.db
    .select({ id: staffProfiles.id })
    .from(staffProfiles)
    .where(and(eq(staffProfiles.employeeId, claim), isNull(staffProfiles.personId), isNull(staffProfiles.pendingPersonId)))
  if (!open) return
  await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const tx = ctx.tx
    await lockDirectory(tx)
    const [mine] = await tx
      .select({ id: staffProfiles.id })
      .from(staffProfiles)
      .where(or(eq(staffProfiles.personId, me.id), eq(staffProfiles.pendingPersonId, me.id)))
    if (mine) return
    const [row] = await tx.select().from(staffProfiles).where(and(eq(staffProfiles.employeeId, claim), isNull(staffProfiles.personId), isNull(staffProfiles.pendingPersonId)))
    if (!row || row.employment !== 'active') return
    const who = `${me.displayName} (${me.username})`
    const subject = { objectKind: 'staff', objectId: row.id, subjectStaffId: row.id, subjectPersonId: me.id, subjectName: row.displayName }
    // Leads anyone now or later (a line not revoked that has not ended): the claim waits for an HR admin (N2).
    const [leads] = await tx
      .select({ id: reportingLines.id })
      .from(reportingLines)
      .where(and(eq(reportingLines.supervisorId, row.id), isNull(reportingLines.revokedAt), or(isNull(reportingLines.validTo), gte(reportingLines.validTo, today()))))
      .limit(1)
    // A record with a certification this person recorded or verified waits too (M1-ter, G1).
    const certifier = !leads && (await certifiedBy(tx, me.id, row.id))
    // 1.88.0 (M2): an admin changed where the claim comes from; every claim waits until an HR admin resumes links.
    const [dept] = !leads && !certifier ? await tx.select({ held: departmentSettings.claimLinksHeld }).from(departmentSettings).where(eq(departmentSettings.id, 1)) : []
    const held = !!dept?.held
    if (leads || certifier || held) {
      await tx.update(staffProfiles).set({ pendingPersonId: me.id, version: sql`${staffProfiles.version} + 1`, updatedAt: sql`now()` }).where(eq(staffProfiles.id, row.id))
      const why = leads
        ? 'the record leads people'
        : certifier
          ? 'the person recorded or verified one of its certifications'
          : "the directory's employee_id source changed and automatic links are held"
      await audit(tx, { actorId: null, action: 'link_hold', ...subject, reason: `directory employee_id claim: ${why}, held for an HR admin`, after: { pendingPersonId: me.id } })
      await notifyHrAdmins(ctx, {
        kind: 'action',
        title: `รอยืนยันการผูกบัญชี: ${who} → ${row.employeeId}`,
        body: leads
          ? `บัญชีนี้เข้าสู่ระบบด้วยรหัสพนักงาน ${row.employeeId} (${row.displayName}) ซึ่งมีผู้ใต้บังคับบัญชาอยู่ จึงยังไม่ผูกให้อัตโนมัติ ตรวจสอบแล้วอนุมัติหรือปฏิเสธในทะเบียนบุคลากร`
          : held
            ? `บัญชีนี้เข้าสู่ระบบด้วยรหัสพนักงาน ${row.employeeId} (${row.displayName}) หลังผู้ดูแลระบบเปลี่ยนแหล่งรหัสพนักงานของไดเรกทอรี จึงยังไม่ผูกให้อัตโนมัติ ตรวจสอบแล้วอนุมัติหรือปฏิเสธในทะเบียนบุคลากร`
            : `บัญชีนี้เข้าสู่ระบบด้วยรหัสพนักงาน ${row.employeeId} (${row.displayName}) ซึ่งเจ้าของบัญชีเป็นผู้บันทึกหรือยืนยันการรับรองของระเบียนนี้เอง จึงยังไม่ผูกให้อัตโนมัติ ให้ผู้ดูแลฝ่ายบุคคลคนอื่นตรวจสอบแล้วอนุมัติพร้อมเหตุผล หรือปฏิเสธ`,
        link: '/admin/people?tab=directory',
        dedupeKey: `hr-claim-hold:${row.id}:${me.id}`,
      })
      return
    }
    await tx.update(staffProfiles).set({ ...linkSet(me.id, 'claim'), version: sql`${staffProfiles.version} + 1`, updatedAt: sql`now()` }).where(eq(staffProfiles.id, row.id))
    await audit(tx, { actorId: null, action: 'link', ...subject, reason: 'directory employee_id claim', before: { personId: null }, after: { personId: me.id, linkSource: 'claim' } })
    await notifyHrAdmins(ctx, {
      title: `ผูกบัญชีจากรหัสพนักงาน: ${who} → ${row.employeeId}`,
      body: `ระบบผูกบัญชีนี้กับระเบียน ${row.employeeId} (${row.displayName}) ตามรหัสพนักงานจาก Keycloak หากไม่ถูกต้อง ให้ยกเลิกการผูกในทะเบียนบุคลากร`,
      link: '/admin/people?tab=directory',
      dedupeKey: `hr-claim-link:${row.id}:${me.id}`,
    })
  })
}

// ---- writing ----

export const versionConflict = (version: number) => new HttpError(409, { error: 'version_conflict', version })

/** Serializes directory writes (lines and links): overlap and cycle checks read, then write. */
export const lockDirectory = (tx: Tx) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('hr:directory'))`)

/** A staff member's supervisor on `date` (a non-revoked line covering it), or null. */
export async function supervisorOn(tx: Db | Tx, staffId: string, date: string): Promise<string | null> {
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

/** The grants lock: every change to hr_grants takes it (the routes, and leaving). */
export const lockGrants = (tx: Tx) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('hr:grants'))`)

export const lastHrAdmin = () => new HttpError(409, { error: 'last_admin', reason: 'hr_admin' })

/** Whether `personId` holds the only active hr_admin grant. Call under `lockGrants`. */
export async function isLastHrAdmin(tx: Db | Tx, personId: string): Promise<boolean> {
  const admins = await tx.select({ personId: hrGrants.personId }).from(hrGrants).where(and(eq(hrGrants.grant, 'hr_admin'), isNull(hrGrants.revokedAt)))
  return admins.length > 0 && admins.every((a) => a.personId === personId)
}

/** Tells every Yoda administrator but `exceptId` (feed, and email when they have it): the grants bootstrap. */
export async function notifyYodaAdmins(ctx: WorkCtx, exceptId: string | null, n: { title: string; body: string; dedupeKey: string }): Promise<void> {
  const admins = await ctx.tx.select({ id: people.id }).from(people).where(eq(people.isAdmin, true))
  for (const { id } of admins) {
    if (id === exceptId) continue
    await notify(ctx, { personId: id, kind: 'security_alert', title: n.title, body: n.body, link: '/admin/people?tab=grants', dedupeKey: `${n.dedupeKey}:${id}` })
  }
}

/**
 * After a revoke: when no HR admin is left, the bootstrap is open again (a Yoda admin may name one), so the Yoda
 * admins are told. The routes refuse to remove the last one; this is the guard for any path that still does.
 */
export async function notifyIfBootstrapReopens(ctx: WorkCtx, actorId: string | null): Promise<void> {
  if (await hrAdminExists(ctx.tx)) return
  await notifyYodaAdmins(ctx, null, {
    title: 'ไม่มีผู้ดูแลข้อมูลบุคลากรเหลืออยู่',
    body: 'สิทธิ์ผู้ดูแลข้อมูลบุคลากรคนสุดท้ายถูกถอน ผู้ดูแลระบบตั้งผู้ดูแลคนใหม่ได้ที่ บุคลากร → สิทธิ์ HR',
    dedupeKey: `hr-bootstrap-reopen:${actorId ?? 'system'}:${Date.now()}`,
  })
}

/**
 * Someone marked left: their lines end (below) and their HR grants go (L5), audited as revokes with the reason, and
 * the HR admins are told. Under the grants lock; the last active HR admin cannot leave (409 last_admin, N1): name
 * another first.
 */
export async function onLeaving(ctx: WorkCtx, actorId: string, staff: ProfileRow, leftOn: string, reason: string): Promise<void> {
  await endLinesOnLeaving(ctx.tx, actorId, staff, leftOn, reason)
  if (!staff.personId) return
  await lockGrants(ctx.tx)
  const grants = await ctx.tx.select().from(hrGrants).where(and(eq(hrGrants.personId, staff.personId), isNull(hrGrants.revokedAt)))
  if (!grants.length) return
  if (grants.some((g) => g.grant === 'hr_admin') && (await isLastHrAdmin(ctx.tx, staff.personId))) throw lastHrAdmin()
  const name = (await namesOf(ctx.tx, [staff])).get(staff.id)!.name
  for (const g of grants) {
    await ctx.tx.update(hrGrants).set({ revokedAt: sql`now()`, revokedBy: actorId }).where(eq(hrGrants.id, g.id))
    await audit(ctx.tx, {
      actorId,
      action: 'revoke',
      objectKind: 'grant',
      objectId: g.id,
      subjectPersonId: staff.personId,
      subjectName: name,
      reason: `left on ${leftOn}${reason ? `: ${reason}` : ''}`,
      before: { grant: g.grant },
      after: { cause: 'left' },
    })
  }
  await notifyHrAdmins(ctx, {
    title: `ถอนสิทธิ์ HR ของ ${name} (พ้นสภาพ)`,
    body: `${name} ถูกบันทึกว่าพ้นสภาพเมื่อ ${leftOn} สิทธิ์ ${grants.map((g) => GRANT_LABEL[g.grant as HrGrantKind]).join(', ')} จึงถูกถอนโดยอัตโนมัติ`,
    link: '/admin/people?tab=grants',
    dedupeKey: `hr-left-revoke:${staff.id}:${leftOn}`,
  })
  await notifyIfBootstrapReopens(ctx, actorId)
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

/**
 * Which of these (person, record) pairs has a certification on the record that the person recorded or verified
 * (M1-ter, G1), as `personId:staffId` keys, in one query. Creating a record certifies nothing.
 */
export async function certifiedPairs(tx: Db | Tx, pairs: readonly { personId: string; staffId: string }[]): Promise<Set<string>> {
  if (!pairs.length) return new Set()
  const personIds = [...new Set(pairs.map((p) => p.personId))]
  const rows = await tx
    .select({ staffId: certifications.staffId, createdBy: certifications.createdBy, verifiedBy: certifications.verifiedBy })
    .from(certifications)
    .where(and(inArray(certifications.staffId, [...new Set(pairs.map((p) => p.staffId))]), or(inArray(certifications.createdBy, personIds), inArray(certifications.verifiedBy, personIds))))
  const hit = new Set(rows.flatMap((r) => [`${r.createdBy}:${r.staffId}`, ...(r.verifiedBy ? [`${r.verifiedBy}:${r.staffId}`] : [])]))
  return new Set(pairs.map((p) => `${p.personId}:${p.staffId}`).filter((k) => hit.has(k)))
}

/** Whether `personId` recorded or verified a certification on record `staffId`. */
export async function certifiedBy(tx: Db | Tx, personId: string, staffId: string): Promise<boolean> {
  return (await certifiedPairs(tx, [{ personId, staffId }])).size > 0
}

/**
 * Linking a person to a record carrying a certification they recorded or verified (G1): another HR admin may (the
 * person themselves never: self_link), with a reason (four eyes, 409 recorded_by_person without one). Such a
 * certification stops counting while the record is theirs, until another HR admin re-verifies it (certification.ts),
 * so the link never turns a self-recorded certification into a counted one.
 */
export async function checkNotCertifier(tx: Db | Tx, personId: string, staffId: string, reason: string): Promise<void> {
  if (!reason.trim() && (await certifiedBy(tx, personId, staffId))) throw invalidState('recorded_by_person')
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

/**
 * A new unit in the tree: its code unique (`unit_code_taken`), its parent existing (`unknown_unit`), recorded in the
 * HR access history (`unit_create`). The หน่วยงาน page (HR admins) and, from 1.113.6, the owning-unit picker (admins and
 * HR admins) both create units here, so the rules and the audit are the same.
 */
export async function createOrgUnit(tx: Tx, actorId: string, input: OrgUnitInput): Promise<UnitRow> {
  const [dup] = await tx.select({ id: orgUnits.id }).from(orgUnits).where(eq(orgUnits.code, input.code))
  if (dup) throw invalidState('unit_code_taken')
  await unitExists(tx, input.parentId)
  const [r] = await tx.insert(orgUnits).values(input).returning()
  await audit(tx, { actorId, action: 'unit_create', objectKind: 'unit', objectId: r!.id, after: { code: r!.code, nameTh: r!.nameTh } })
  return r!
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
