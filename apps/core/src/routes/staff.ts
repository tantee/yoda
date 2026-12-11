import {
  GrantInput,
  HrAuditEntry,
  HrGrant,
  HrMe,
  LineRevoke,
  MyHrAuditEntry,
  OrgUnitInput,
  OrgUnitPatch,
  StaffImportRequest,
  StaffInput,
  StaffModule,
  StaffPatch,
  SupervisorChange,
  type HrGrantKind,
  type Me,
} from '@yoda/shared'
import { and, asc, desc, eq, isNull, ne, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { forbidden, HttpError, invalidState, notFound, requireAdmin, requireStaff } from '../auth/plugin.js'
import { departmentSettings, hrAudit, hrGrants, orgUnits, people, reportingLines, staffProfiles } from '../db/schema.js'
import { toCsv } from '../timesheet/export.js'
import { exportCsv, importCsv } from '../staff/csv.js'
import {
  allProfiles,
  audit,
  auditFields,
  auditReads,
  checkLinkable,
  detailOf,
  endLinesOnLeaving,
  hrAccess,
  hrAdminNames,
  hrGate,
  leadsToday,
  linesOf,
  linkByClaim,
  lockDirectory,
  profileById,
  profilesOut,
  requireHrAdmin,
  requireHrReader,
  setSupervisor,
  staffModuleOn,
  teamMembers,
  teamOf,
  toUnit,
  unitExists,
  unlinkedStaff,
  versionConflict,
} from '../staff/service.js'

const IdParams = z.object({ id: z.string().uuid() })
const AuditQuery = z.object({ staffId: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(500).default(200) })
const lastHrAdmin = () => new HttpError(409, { error: 'last_admin', reason: 'hr_admin' })

/**
 * บุคลากรและสมรรถนะ, phase 1: the staff directory (docs/design/staff-management-proposal.md §7, §11). Every route
 * checks the person's access itself (service.ts); the module switch is the department's (Yoda admins, D2).
 */
export function staffRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

  // ---- the module switch (Yoda admins) ----

  app.get('/admin/staff-module', async (request) => {
    requireAdmin(request)
    return StaffModule.parse({ enabled: await staffModuleOn(db()) })
  })

  app.put('/admin/staff-module', async (request) => {
    requireAdmin(request)
    const { enabled } = StaffModule.parse(request.body)
    await db().transaction(async (tx) => {
      const values = { staffModule: enabled, updatedBy: request.me.id, updatedAt: sql`now()` }
      await tx.insert(departmentSettings).values({ id: 1, ...values }).onConflictDoUpdate({ target: departmentSettings.id, set: values })
      await audit(tx, { actorId: request.me.id, action: 'module', objectKind: 'module', after: { enabled } })
    })
    return { enabled }
  })

  // ---- my own record (every staff member) ----

  app.get('/hr/me', async (request) => {
    if (!request.me.isStaff) throw notFound()
    if (!(await staffModuleOn(db()))) return HrMe.parse({ module: false, enrolled: false, profile: null, grants: [], isSupervisor: false, hrAdmins: [] })
    await linkByClaim(db(), request.me, request.employeeIdClaim)
    const a = await hrAccess(db(), request.me)
    const [profile] = a.profile ? await profilesOut(db(), [a.profile]) : []
    const team = a.profile ? await teamOf(db(), a.profile.id) : []
    return HrMe.parse({
      module: true,
      enrolled: !!a.profile,
      profile: profile ?? null,
      grants: [...a.grants],
      isSupervisor: team.length > 0,
      hrAdmins: a.profile ? [] : await hrAdminNames(db()),
    })
  })

  /** Who else read or changed my HR data (§7.2). */
  app.get('/hr/me/audit', async (request) => {
    if (!request.me.isStaff) throw notFound()
    const a = await hrAccess(db(), request.me)
    if (!a.module) throw notFound()
    const actor = alias(people, 'actor')
    const rows = await db()
      .select({ id: hrAudit.id, actorName: actor.displayName, action: hrAudit.action, createdAt: hrAudit.createdAt })
      .from(hrAudit)
      .leftJoin(actor, eq(actor.id, hrAudit.actorId))
      .where(
        and(
          or(eq(hrAudit.subjectPersonId, request.me.id), a.profile ? eq(hrAudit.subjectStaffId, a.profile.id) : sql`false`),
          or(isNull(hrAudit.actorId), ne(hrAudit.actorId, request.me.id)),
        ),
      )
      .orderBy(desc(hrAudit.createdAt))
      .limit(200)
    return rows.map((r) => MyHrAuditEntry.parse({ ...r, createdAt: r.createdAt.toISOString() }))
  })

  /** Export my data (§7.2): my record, lines (as staff and as supervisor), grants and the audit of my data. */
  app.get('/hr/me/export', async (request, reply) => {
    if (!request.me.isStaff) throw notFound()
    const a = await hrAccess(db(), request.me)
    if (!a.module) throw notFound()
    const profile = a.profile ? await detailOf(db(), a.profile) : null
    const leads = a.profile ? await teamMembers(db(), a.profile.id) : []
    const grants = await db().select().from(hrGrants).where(eq(hrGrants.personId, request.me.id)).orderBy(asc(hrGrants.grantedAt))
    const actor = alias(people, 'actor')
    const log = await db()
      .select({ action: hrAudit.action, actorName: actor.displayName, reason: hrAudit.reason, before: hrAudit.before, after: hrAudit.after, createdAt: hrAudit.createdAt })
      .from(hrAudit)
      .leftJoin(actor, eq(actor.id, hrAudit.actorId))
      .where(or(eq(hrAudit.subjectPersonId, request.me.id), a.profile ? eq(hrAudit.subjectStaffId, a.profile.id) : sql`false`))
      .orderBy(asc(hrAudit.createdAt))
    const body = {
      exportedAt: new Date().toISOString(),
      account: { username: request.me.username, displayName: request.me.displayName, email: request.me.email },
      staffRecord: profile,
      directReportsToday: leads,
      hrGrants: grants.map((g) => ({ grant: g.grant, grantedAt: g.grantedAt.toISOString(), revokedAt: g.revokedAt?.toISOString() ?? null })),
      auditOfMyData: log.map((l) => ({ ...l, createdAt: l.createdAt.toISOString() })),
    }
    reply.header('content-disposition', 'attachment; filename="my-staff-data.json"')
    reply.header('cache-control', 'no-store')
    return reply.type('application/json; charset=utf-8').send(JSON.stringify(body, null, 2))
  })

  // ---- my team (supervisors) ----

  app.get('/hr/team', async (request) => {
    const a = await hrGate(db(), request.me)
    return a.profile ? teamMembers(db(), a.profile.id) : []
  })

  app.get('/hr/team/export', async (request, reply) => {
    const a = await hrGate(db(), request.me)
    const team = a.profile ? await teamMembers(db(), a.profile.id) : []
    await audit(
      db(),
      team.map((m) => ({ actorId: request.me.id, action: 'export' as const, objectKind: 'team', objectId: m.staffId, subjectStaffId: m.staffId, subjectPersonId: m.personId, subjectName: m.name })),
    )
    reply.header('content-disposition', 'attachment; filename="my-team.csv"')
    reply.header('cache-control', 'no-store')
    return reply.type('text/csv; charset=utf-8').send(toCsv({ header: ['employee_id', 'display_name', 'position', 'unit', 'since'], rows: team.map((m) => [m.employeeId, m.name, m.position, m.unit, m.since]) }))
  })

  // ---- the directory (HR admins and HR viewers) ----

  app.get('/hr/staff', async (request) => {
    const a = await hrGate(db(), request.me)
    requireHrReader(a)
    const rows = await allProfiles(db())
    await auditReads(db(), a, 'view_list', rows)
    return profilesOut(db(), rows)
  })

  /** One record: HR readers (audited), the person, or their current supervisor. */
  app.get('/hr/staff/:id', async (request) => {
    const a = await hrGate(db(), request.me)
    const { id } = IdParams.parse(request.params)
    const row = await profileById(db(), id)
    if (!row) throw notFound()
    const own = row.personId === request.me.id
    if (!own && !a.hrReader && !(a.profile && (await leadsToday(db(), a.profile.id, row.id)))) throw notFound()
    if (!own && a.hrReader) await auditReads(db(), a, 'view', [row])
    return detailOf(db(), row)
  })

  app.post('/hr/staff', async (request, reply) => {
    const a = await hrGate(db(), request.me)
    requireHrAdmin(a)
    const input = StaffInput.parse(request.body)
    const row = await db().transaction(async (tx) => {
      await lockDirectory(tx)
      const [dup] = await tx.select({ id: staffProfiles.id }).from(staffProfiles).where(eq(staffProfiles.employeeId, input.employeeId))
      if (dup) throw invalidState('employee_id_taken')
      if (input.personId) await checkLinkable(tx, input.personId, null)
      await unitExists(tx, input.unitId)
      const [r] = await tx
        .insert(staffProfiles)
        .values({ employeeId: input.employeeId, displayName: input.name, position: input.position, orgUnitId: input.unitId, personId: input.personId, source: 'manual', createdBy: request.me.id })
        .returning()
      await audit(tx, { actorId: request.me.id, action: 'create', objectKind: 'staff', objectId: r!.id, subjectStaffId: r!.id, subjectPersonId: r!.personId, subjectName: r!.displayName, reason: input.reason, after: auditFields(r!) })
      return r!
    })
    return reply.status(201).send(await detailOf(db(), row))
  })

  app.patch('/hr/staff/:id', async (request) => {
    const a = await hrGate(db(), request.me)
    requireHrAdmin(a)
    const { id } = IdParams.parse(request.params)
    const patch = StaffPatch.parse(request.body)
    const row = await db().transaction(async (tx) => {
      await lockDirectory(tx)
      const cur = await profileById(tx, id)
      if (!cur) throw notFound()
      if (cur.version !== patch.version) throw versionConflict(cur.version)
      if (patch.employeeId && patch.employeeId !== cur.employeeId) {
        const [dup] = await tx.select({ id: staffProfiles.id }).from(staffProfiles).where(eq(staffProfiles.employeeId, patch.employeeId))
        if (dup) throw invalidState('employee_id_taken')
      }
      if (patch.personId) await checkLinkable(tx, patch.personId, cur.id)
      if (patch.unitId !== undefined) await unitExists(tx, patch.unitId)
      const employment = patch.employment ?? cur.employment
      const leftOn = patch.leftOn !== undefined ? patch.leftOn : employment === 'active' ? null : cur.leftOn
      if (employment === 'left' && !leftOn) throw invalidState('left_on_required')
      const [r] = await tx
        .update(staffProfiles)
        .set({
          ...(patch.employeeId !== undefined && { employeeId: patch.employeeId }),
          ...(patch.name !== undefined && { displayName: patch.name }),
          ...(patch.position !== undefined && { position: patch.position }),
          ...(patch.unitId !== undefined && { orgUnitId: patch.unitId }),
          ...(patch.personId !== undefined && { personId: patch.personId }),
          employment,
          leftOn: employment === 'active' ? null : leftOn,
          version: sql`${staffProfiles.version} + 1`,
          updatedAt: sql`now()`,
        })
        .where(eq(staffProfiles.id, id))
        .returning()
      const action = patch.personId !== undefined && patch.personId !== cur.personId ? (patch.personId ? 'link' : 'unlink') : 'update'
      await audit(tx, { actorId: request.me.id, action, objectKind: 'staff', objectId: id, subjectStaffId: id, subjectPersonId: r!.personId ?? cur.personId, subjectName: r!.displayName, reason: patch.reason, before: auditFields(cur), after: auditFields(r!) })
      if (r!.employment === 'left' && cur.employment !== 'left') await endLinesOnLeaving(tx, request.me.id, r!, r!.leftOn!, patch.reason)
      return r!
    })
    return detailOf(db(), row)
  })

  app.post('/hr/staff/:id/supervisor', async (request) => {
    const a = await hrGate(db(), request.me)
    requireHrAdmin(a)
    const { id } = IdParams.parse(request.params)
    const body = SupervisorChange.parse(request.body)
    const row = await db().transaction(async (tx) => {
      await lockDirectory(tx)
      const staff = await profileById(tx, id)
      if (!staff) throw notFound()
      if (staff.employment !== 'active') throw invalidState('staff_left')
      await setSupervisor(tx, request.me.id, staff, body.supervisorId, body.validFrom, body.reason)
      return staff
    })
    return detailOf(db(), row)
  })

  app.post('/hr/lines/:id/revoke', async (request) => {
    const a = await hrGate(db(), request.me)
    requireHrAdmin(a)
    const { id } = IdParams.parse(request.params)
    const { reason } = LineRevoke.parse(request.body)
    const staffId = await db().transaction(async (tx) => {
      await lockDirectory(tx)
      const [line] = await tx.select().from(reportingLines).where(eq(reportingLines.id, id))
      if (!line) throw notFound()
      if (line.revokedAt) throw invalidState('revoked')
      await tx.update(reportingLines).set({ revokedAt: sql`now()` }).where(eq(reportingLines.id, id))
      const staff = await profileById(tx, line.staffId)
      await audit(tx, { actorId: request.me.id, action: 'line_revoke', objectKind: 'line', objectId: id, subjectStaffId: line.staffId, subjectPersonId: staff?.personId ?? null, subjectName: staff?.displayName ?? null, reason, before: { supervisorId: line.supervisorId, validFrom: line.validFrom, validTo: line.validTo } })
      return line.staffId
    })
    return linesOf(db(), staffId)
  })

  /** Signed-in staff with no record yet (enrolment, D18). */
  app.get('/hr/unlinked', async (request) => {
    const a = await hrGate(db(), request.me)
    requireHrReader(a)
    const rows = await unlinkedStaff(db())
    return rows.map((r) => ({ ...r, lastSeenAt: r.lastSeenAt.toISOString() }))
  })

  // ---- units ----

  app.get('/hr/units', async (request) => {
    const a = await hrGate(db(), request.me)
    requireHrReader(a)
    return (await db().select().from(orgUnits).orderBy(asc(orgUnits.code))).map(toUnit)
  })

  app.post('/hr/units', async (request, reply) => {
    const a = await hrGate(db(), request.me)
    requireHrAdmin(a)
    const input = OrgUnitInput.parse(request.body)
    const row = await db().transaction(async (tx) => {
      const [dup] = await tx.select({ id: orgUnits.id }).from(orgUnits).where(eq(orgUnits.code, input.code))
      if (dup) throw invalidState('unit_code_taken')
      await unitExists(tx, input.parentId)
      const [r] = await tx.insert(orgUnits).values(input).returning()
      await audit(tx, { actorId: request.me.id, action: 'unit_create', objectKind: 'unit', objectId: r!.id, after: { code: r!.code, nameTh: r!.nameTh } })
      return r!
    })
    return reply.status(201).send(toUnit(row))
  })

  app.patch('/hr/units/:id', async (request) => {
    const a = await hrGate(db(), request.me)
    requireHrAdmin(a)
    const { id } = IdParams.parse(request.params)
    const patch = OrgUnitPatch.parse(request.body)
    const row = await db().transaction(async (tx) => {
      const [cur] = await tx.select().from(orgUnits).where(eq(orgUnits.id, id))
      if (!cur) throw notFound()
      if (patch.parentId) {
        if (patch.parentId === id) throw invalidState('unit_cycle')
        // No cycle: walk up from the new parent.
        for (let at: string | null = patch.parentId; at; ) {
          if (at === id) throw invalidState('unit_cycle')
          const [u] = await tx.select({ parentId: orgUnits.parentId }).from(orgUnits).where(eq(orgUnits.id, at))
          if (!u) throw invalidState('unknown_unit')
          at = u.parentId
        }
      }
      const [r] = await tx.update(orgUnits).set(patch).where(eq(orgUnits.id, id)).returning()
      await audit(tx, { actorId: request.me.id, action: 'unit_update', objectKind: 'unit', objectId: id, before: toUnit(cur), after: toUnit(r!) })
      return r!
    })
    return toUnit(row)
  })

  // ---- grants (Yoda admins and HR admins; D4) ----

  const grantsReader = async (me: Me, write: boolean) => {
    const a = await hrAccess(db(), me)
    if (me.isAdmin) return a
    if (!me.isStaff || !a.module) throw notFound()
    if (write ? !a.hrAdmin : !a.hrReader) throw a.profile || a.hrReader ? forbidden() : notFound()
    return a
  }

  app.get('/hr/grants', async (request) => {
    requireStaff(request)
    await grantsReader(request.me, false)
    const granter = alias(people, 'granter')
    const rows = await db()
      .select({ g: hrGrants, personName: people.displayName, grantedBy: granter.displayName })
      .from(hrGrants)
      .innerJoin(people, eq(people.id, hrGrants.personId))
      .leftJoin(granter, eq(granter.id, hrGrants.grantedBy))
      .where(isNull(hrGrants.revokedAt))
      .orderBy(asc(people.displayName))
    return rows.map((r) => HrGrant.parse({ id: r.g.id, personId: r.g.personId, personName: r.personName, grant: r.g.grant, scope: r.g.scope, grantedBy: r.grantedBy, grantedAt: r.g.grantedAt.toISOString() }))
  })

  app.post('/hr/grants', async (request, reply) => {
    requireStaff(request)
    await grantsReader(request.me, true)
    const input = GrantInput.parse(request.body)
    const row = await db().transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('hr:grants'))`)
      const [p] = await tx.select().from(people).where(eq(people.id, input.personId))
      if (!p) throw notFound()
      if (!(p.isAdmin || (p.staffOverride ?? p.lastSeenStaff))) throw new HttpError(422, { error: 'not_staff' })
      const [cur] = await tx.select().from(hrGrants).where(and(eq(hrGrants.personId, input.personId), eq(hrGrants.grant, input.grant), isNull(hrGrants.revokedAt)))
      if (cur) return cur
      const [r] = await tx.insert(hrGrants).values({ personId: input.personId, grant: input.grant, grantedBy: request.me.id }).returning()
      await audit(tx, { actorId: request.me.id, action: 'grant', objectKind: 'grant', objectId: r!.id, subjectPersonId: p.id, subjectName: p.displayName, reason: input.reason, after: { grant: input.grant } })
      return r!
    })
    return reply.status(201).send({ id: row.id, grant: row.grant as HrGrantKind, personId: row.personId })
  })

  app.delete('/hr/grants/:id', async (request, reply) => {
    requireStaff(request)
    await grantsReader(request.me, true)
    const { id } = IdParams.parse(request.params)
    await db().transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('hr:grants'))`)
      const [g] = await tx.select().from(hrGrants).where(and(eq(hrGrants.id, id), isNull(hrGrants.revokedAt)))
      if (!g) throw notFound()
      if (g.grant === 'hr_admin') {
        const [other] = await tx.select({ id: hrGrants.id }).from(hrGrants).where(and(eq(hrGrants.grant, 'hr_admin'), isNull(hrGrants.revokedAt), ne(hrGrants.id, id))).limit(1)
        if (!other) throw lastHrAdmin()
      }
      await tx.update(hrGrants).set({ revokedAt: sql`now()`, revokedBy: request.me.id }).where(eq(hrGrants.id, id))
      const [p] = await tx.select({ name: people.displayName }).from(people).where(eq(people.id, g.personId))
      await audit(tx, { actorId: request.me.id, action: 'revoke', objectKind: 'grant', objectId: id, subjectPersonId: g.personId, subjectName: p?.name ?? null, before: { grant: g.grant } })
    })
    return reply.status(204).send()
  })

  // ---- audit (HR admins) ----

  app.get('/hr/audit', async (request) => {
    const a = await hrGate(db(), request.me)
    requireHrAdmin(a)
    const q = AuditQuery.parse(request.query)
    const actor = alias(people, 'actor')
    const rows = await db()
      .select({ r: hrAudit, actorName: actor.displayName })
      .from(hrAudit)
      .leftJoin(actor, eq(actor.id, hrAudit.actorId))
      .where(q.staffId ? eq(hrAudit.subjectStaffId, q.staffId) : sql`true`)
      .orderBy(desc(hrAudit.createdAt))
      .limit(q.limit)
    return rows.map(({ r, actorName }) =>
      HrAuditEntry.parse({
        id: r.id,
        actorName,
        subjectName: r.subjectName,
        action: r.action,
        objectKind: r.objectKind,
        reason: r.reason,
        // An import's own row keeps the whole result; the list shows its counts only.
        before: r.before,
        after: r.objectKind === 'file' && r.after && 'result' in r.after ? { counts: (r.after.result as { counts: unknown }).counts } : r.after,
        createdAt: r.createdAt.toISOString(),
      }),
    )
  })

  // ---- CSV ----

  app.get('/hr/export', async (request, reply) => {
    const a = await hrGate(db(), request.me)
    requireHrReader(a)
    const rows = await allProfiles(db())
    await auditReads(db(), a, 'export', rows)
    reply.header('content-disposition', `attachment; filename="staff-${new Date().toISOString().slice(0, 10)}.csv"`)
    reply.header('cache-control', 'no-store')
    return reply.type('text/csv; charset=utf-8').send(exportCsv(await profilesOut(db(), rows)))
  })

  app.post('/hr/import', { bodyLimit: 4 * 1024 * 1024 }, async (request) => {
    const a = await hrGate(db(), request.me)
    requireHrAdmin(a)
    const body = StaffImportRequest.parse(request.body)
    return db().transaction((tx) => importCsv(tx, request.me.id, body.csv, body.dryRun, body.commandId))
  })

}
