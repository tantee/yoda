import { myPortfolioExport } from '../staff/portfolio.js'
import { myPlanningExport } from '../staff/planning.js'
import {
  GrantInput,
  HrAuditEntry,
  HrGrant,
  HrMe,
  LineRevoke,
  MyHrAuditEntry,
  OrgUnitInput,
  OrgUnitPatch,
  PendingLinkDecision,
  StaffImportRequest,
  StaffInput,
  StaffModule,
  StaffModuleState,
  StaffPatch,
  SupervisorChange,
  type HrGrantKind,
  type Me,
  ClaimLinksState,
} from '@yoda/shared'
import { and, asc, desc, eq, isNull, ne, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { forbidden, HttpError, invalidState, notFound, requireAdmin, requireStaff } from '../auth/plugin.js'
import { careerTracks, departmentSettings, hrAudit, hrGrants, orgUnits, people, reportingLines, staffProfiles } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import { toCsv } from '../timesheet/export.js'
import { exportCsv, importCsv } from '../staff/csv.js'
import { runWork } from '../work/context.js'
import { backfillOwnerUnits } from '../projects/owner-unit.js'
import { credentialCooling } from '../auth/credential-cooling.js'
import {
  allProfiles,
  audit,
  auditFields,
  auditOfPerson,
  auditReads,
  checkLinkable,
  checkNotCertifier,
  detailOf,
  GRANT_LABEL,
  hrAccess,
  hrAdminExists,
  hrAdminNames,
  hrGate,
  isLastHrAdmin,
  lastHrAdmin,
  lockGrants,
  notifyIfBootstrapReopens,
  notifyYodaAdmins,
  leadsToday,
  linesOf,
  linkByClaim,
  linkSet,
  lockDirectory,
  notifyHrAdmins,
  onLeaving,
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
import { claimLinksHeld, resumeClaimLinks } from '../keycloak/directory-state.js'

const IdParams = z.object({ id: z.string().uuid() })
const ClaimLinksResume = z.object({ reason: z.string().trim().max(500).default('') })
const AuditQuery = z.object({ staffId: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(500).default(200) })
const selfGrant = () => new HttpError(403, { error: 'self_grant' })
/**
 * As grants: an HR admin never changes the link of their own record (unlinking it, or linking a record to themselves),
 * so the record stays theirs for the certification rules (security re-check of 1.75.0, M1-bis); another admin does it.
 */
const selfLink = () => new HttpError(403, { error: 'self_link' })
const bootstrapOnly = () => new HttpError(403, { error: 'bootstrap_hr_admin_only' })

/**
 * บุคลากรและสมรรถนะ, phase 1: the staff directory (docs/design/staff-management-proposal.md §7, §11). Every route
 * checks the person's access itself (service.ts); the module switch is the department's (Yoda admins, D2).
 */
export function staffRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

  // ---- the module switch (Yoda admins) ----

  /** The switch, and only what the grants bootstrap needs: whether an HR admin exists (no names, D4). */
  app.get('/admin/staff-module', async (request) => {
    requireAdmin(request)
    return StaffModuleState.parse({
      enabled: await staffModuleOn(db()),
      hrAdminExists: await hrAdminExists(db()),
      keycloakWarnings: app.deps.keycloak?.status().lastSync?.warnings ?? [],
    })
  })

  app.put('/admin/staff-module', async (request) => {
    requireAdmin(request)
    const { enabled } = StaffModule.parse(request.body)
    await runWork(app.deps, { id: request.me.id, kind: 'person' }, async (ctx) => {
      const { tx } = ctx
      const wasOn = await staffModuleOn(tx)
      const values = { staffModule: enabled, updatedBy: request.me.id, updatedAt: sql`now()` }
      await tx.insert(departmentSettings).values({ id: 1, ...values }).onConflictDoUpdate({ target: departmentSettings.id, set: values })
      await audit(tx, { actorId: request.me.id, action: 'module', objectKind: 'module', after: { enabled } })
      // 1.113.4: switched on, projects without an owning unit get their PMs' unit (the upgrade did it only if it was on).
      if (enabled && !wasOn) await backfillOwnerUnits(ctx)
    })
    return { enabled }
  })

  // ---- my own record (every staff member) ----

  app.get('/hr/me', async (request) => {
    if (!request.me.isStaff) throw notFound()
    if (!(await staffModuleOn(db()))) return HrMe.parse({ module: false, enrolled: false, profile: null, grants: [], isSupervisor: false, hrAdmins: [] })
    await linkByClaim(app.deps, request.me, request.employeeIdClaim)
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
      committeeGroups: [...a.committeeGroups].sort(),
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
        and(auditOfPerson(request.me.id, a.profile), or(isNull(hrAudit.actorId), ne(hrAudit.actorId, request.me.id))),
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
      .where(auditOfPerson(request.me.id, a.profile))
      .orderBy(asc(hrAudit.createdAt))
    const body = {
      exportedAt: new Date().toISOString(),
      account: { username: request.me.username, displayName: request.me.displayName, email: request.me.email },
      staffRecord: profile,
      directReportsToday: leads,
      hrGrants: grants.map((g) => ({ grant: g.grant, grantedAt: g.grantedAt.toISOString(), revokedAt: g.revokedAt?.toISOString() ?? null })),
      auditOfMyData: log.map((l) => ({ ...l, createdAt: l.createdAt.toISOString() })),
      // Phase 3 (1.75.0): expectations, goals, IDPs, certifications and exam history.
      competency: a.profile ? await myPlanningExport(db(), a.profile.id) : null,
      portfolio: a.profile ? await myPortfolioExport(db(), a.profile.id) : null,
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
    await auditReads(db(), a, 'export', team.map((m) => ({ id: m.staffId, personId: m.personId, displayName: m.name })), 'team')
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
    return profilesOut(db(), rows, a.hrAdmin)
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
    return detailOf(db(), row, a.hrAdmin)
  })

  app.post('/hr/staff', async (request, reply) => {
    const a = await hrGate(db(), request.me)
    requireHrAdmin(a)
    const input = StaffInput.parse(request.body)
    const row = await db().transaction(async (tx) => {
      await lockDirectory(tx)
      const [dup] = await tx.select({ id: staffProfiles.id }).from(staffProfiles).where(eq(staffProfiles.employeeId, input.employeeId))
      if (dup) throw invalidState('employee_id_taken')
      // Nobody links a record to themselves, a new one included: another HR admin does it (M1-ter).
      if (input.personId === request.me.id) throw selfLink()
      if (input.personId) {
        await checkLinkable(tx, input.personId, null)
        await tx.update(staffProfiles).set({ pendingPersonId: null }).where(eq(staffProfiles.pendingPersonId, input.personId))
      }
      await unitExists(tx, input.unitId)
      const [r] = await tx
        .insert(staffProfiles)
        .values({ employeeId: input.employeeId, displayName: input.name, position: input.position, orgUnitId: input.unitId, ...linkSet(input.personId, 'hr'), source: 'manual', createdBy: request.me.id })
        .returning()
      await audit(tx, { actorId: request.me.id, action: 'create', objectKind: 'staff', objectId: r!.id, subjectStaffId: r!.id, subjectPersonId: r!.personId, subjectName: r!.displayName, reason: input.reason, after: auditFields(r!) })
      return r!
    })
    return reply.status(201).send(await detailOf(db(), row, true))
  })

  app.patch('/hr/staff/:id', async (request) => {
    const a = await hrGate(db(), request.me)
    requireHrAdmin(a)
    const { id } = IdParams.parse(request.params)
    const patch = StaffPatch.parse(request.body)
    const row = await runWork(app.deps, { id: request.me.id, kind: 'person' }, async (ctx) => {
      const tx = ctx.tx
      await lockDirectory(tx)
      const cur = await profileById(tx, id)
      if (!cur) throw notFound()
      if (cur.version !== patch.version) throw versionConflict(cur.version)
      if (patch.employeeId && patch.employeeId !== cur.employeeId) {
        const [dup] = await tx.select({ id: staffProfiles.id }).from(staffProfiles).where(eq(staffProfiles.employeeId, patch.employeeId))
        if (dup) throw invalidState('employee_id_taken')
      }
      const relink = patch.personId !== undefined && patch.personId !== cur.personId
      if (relink && (cur.personId === request.me.id || patch.personId === request.me.id)) throw selfLink()
      if (patch.personId && relink) {
        await checkLinkable(tx, patch.personId, cur.id)
        await checkNotCertifier(tx, patch.personId, cur.id, patch.reason)
        // A claim this person waits on elsewhere is settled by this link.
        await tx.update(staffProfiles).set({ pendingPersonId: null }).where(eq(staffProfiles.pendingPersonId, patch.personId))
      }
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
          ...(relink && linkSet(patch.personId ?? null, 'hr')),
          employment,
          leftOn: employment === 'active' ? null : leftOn,
          version: sql`${staffProfiles.version} + 1`,
          updatedAt: sql`now()`,
        })
        .where(eq(staffProfiles.id, id))
        .returning()
      const action = relink ? (patch.personId ? 'link' : 'unlink') : 'update'
      await audit(tx, { actorId: request.me.id, action, objectKind: 'staff', objectId: id, subjectStaffId: id, subjectPersonId: r!.personId ?? cur.personId, subjectName: r!.displayName, reason: patch.reason, before: auditFields(cur), after: auditFields(r!) })
      if (r!.employment === 'left' && cur.employment !== 'left') await onLeaving(ctx, request.me.id, r!, r!.leftOn!, patch.reason)
      return r!
    })
    return detailOf(db(), row, true)
  })

  /** Whether automatic employee-ID links are held after a directory change (1.88.0, security review M2). */
  app.get('/hr/claim-links', async (request) => {
    const a = await hrGate(db(), request.me)
    requireHrReader(a)
    return ClaimLinksState.parse({ held: await claimLinksHeld(app.deps) })
  })

  /** An HR admin resumes automatic employee-ID links (audited); the claims held meanwhile stay for an answer each. */
  app.post('/hr/claim-links/resume', async (request) => {
    const a = await hrGate(db(), request.me)
    requireHrAdmin(a)
    const { reason } = ClaimLinksResume.parse(request.body ?? {})
    if (!(await resumeClaimLinks(app.deps, request.me.id, reason))) throw invalidState('not_held')
    return ClaimLinksState.parse({ held: null })
  })

  /** An HR admin's answer to a claim link held because the record leads people (M2). */
  app.post('/hr/staff/:id/pending-link', async (request) => {
    const a = await hrGate(db(), request.me)
    requireHrAdmin(a)
    const { id } = IdParams.parse(request.params)
    const body = PendingLinkDecision.parse(request.body)
    const row = await db().transaction(async (tx) => {
      await lockDirectory(tx)
      const cur = await profileById(tx, id)
      if (!cur) throw notFound()
      if (cur.version !== body.version) throw versionConflict(cur.version)
      if (!cur.pendingPersonId) throw invalidState('no_pending_link')
      const personId = cur.pendingPersonId
      if (body.approve && personId === request.me.id) throw selfLink()
      const [p] = await tx.select({ name: people.displayName }).from(people).where(eq(people.id, personId))
      if (body.approve) {
        if (cur.personId) throw invalidState('record_linked')
        await checkLinkable(tx, personId, cur.id)
        await checkNotCertifier(tx, personId, cur.id, body.reason)
      }
      const [r] = await tx
        .update(staffProfiles)
        .set({ ...(body.approve ? linkSet(personId, 'hr') : { pendingPersonId: null }), version: sql`${staffProfiles.version} + 1`, updatedAt: sql`now()` })
        .where(eq(staffProfiles.id, id))
        .returning()
      await audit(tx, {
        actorId: request.me.id,
        action: body.approve ? 'link' : 'link_reject',
        objectKind: 'staff',
        objectId: id,
        subjectStaffId: id,
        subjectPersonId: personId,
        subjectName: p?.name ?? cur.displayName,
        reason: body.reason,
        before: { personId: cur.personId, pendingPersonId: personId },
        after: { personId: r!.personId, pendingPersonId: null },
      })
      return r!
    })
    return detailOf(db(), row, true)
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
    return detailOf(db(), row, true)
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

  // ---- grants (D4) ----
  //
  // HR admins grant and revoke, never to themselves. A Yoda admin is no HR admin by being one: they may act only while
  // no HR admin is active (the bootstrap), and then only to name the first one, themselves included (a small team's
  // admin may be its HR admin). Every grant and revoke is audited and told to the active HR admins.

  /** Who may manage grants now; checked inside the grants lock, so two bootstraps cannot both pass. */
  const grantManager = async (tx: Parameters<typeof hrAccess>[0], me: Me): Promise<'hr_admin' | 'bootstrap'> => {
    const a = await hrAccess(tx, me)
    if (a.hrAdmin && a.module) return 'hr_admin'
    if (me.isAdmin && !(await hrAdminExists(tx))) return 'bootstrap'
    throw me.isAdmin || a.profile || a.hrReader ? forbidden() : notFound()
  }

  /** The grant list: HR readers only (a Yoda admin without a grant reads none of it, D4); the read is audited. */
  app.get('/hr/grants', async (request) => {
    requireStaff(request)
    const a = await hrAccess(db(), request.me)
    if (!a.module || !a.hrReader) throw a.profile || a.hrReader || request.me.isAdmin ? forbidden() : notFound()
    const granter = alias(people, 'granter')
    const rows = await db()
      .select({ g: hrGrants, personName: people.displayName, grantedBy: granter.displayName })
      .from(hrGrants)
      .innerJoin(people, eq(people.id, hrGrants.personId))
      .leftJoin(granter, eq(granter.id, hrGrants.grantedBy))
      .where(isNull(hrGrants.revokedAt))
      .orderBy(asc(people.displayName))
    await audit(db(), {
      actorId: request.me.id,
      action: 'view_list',
      objectKind: 'grants',
      subjectPersonIds: [...new Set(rows.map((r) => r.g.personId).filter((x) => x !== request.me.id))],
      after: { count: rows.length },
    })
    return rows.map((r) => HrGrant.parse({ id: r.g.id, personId: r.g.personId, personName: r.personName, grant: r.g.grant, scope: r.g.scope, grantedBy: r.grantedBy, grantedAt: r.g.grantedAt.toISOString() }))
  })

  app.post('/hr/grants', async (request, reply) => {
    requireStaff(request)
    const input = GrantInput.parse(request.body)
    const me = request.me
    const row = await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      const tx = ctx.tx
      await lockGrants(tx)
      const as = await grantManager(tx, me)
      if (as === 'bootstrap' && input.grant !== 'hr_admin') throw bootstrapOnly()
      if (as === 'hr_admin' && input.personId === me.id) throw selfGrant()
      const [p] = await tx.select().from(people).where(eq(people.id, input.personId))
      if (!p) throw notFound()
      if (!(p.isAdmin || (p.staffOverride ?? p.lastSeenStaff))) throw new HttpError(422, { error: 'not_staff' })
      // Never HR admin to someone whose sign-in an administrator set within 7 days (1.105.0 re-review 2, N1): an admin
      // who is an HR admin could otherwise add a puppet, make it HR admin and be the four eyes alone.
      if (input.grant === 'hr_admin' && (await credentialCooling(tx, p.id))) throw new HttpError(403, { error: 'forbidden', reason: 'credential_cooling' })
      // A committee grant is scoped to a career-track group (phase 5): one that exists.
      if (input.scope) {
        const [g] = await tx.select({ id: careerTracks.id }).from(careerTracks).where(eq(careerTracks.groupCode, input.scope)).limit(1)
        if (!g) throw invalidState('unknown_track_group')
      }
      const sameScope = input.scope ? eq(hrGrants.scope, input.scope) : isNull(hrGrants.scope)
      const [cur] = await tx.select().from(hrGrants).where(and(eq(hrGrants.personId, input.personId), eq(hrGrants.grant, input.grant), sameScope, isNull(hrGrants.revokedAt)))
      if (cur) return cur
      const [r] = await tx.insert(hrGrants).values({ personId: input.personId, grant: input.grant, scope: input.scope, grantedBy: me.id }).returning()
      await audit(tx, { actorId: me.id, action: 'grant', objectKind: 'grant', objectId: r!.id, subjectPersonId: p.id, subjectName: p.displayName, reason: input.reason, after: { grant: input.grant, ...(input.scope && { scope: input.scope }), ...(as === 'bootstrap' && { bootstrap: true }) } })
      await notifyHrAdmins(ctx, {
        title: `ให้สิทธิ์ ${GRANT_LABEL[input.grant]}${input.scope ? ` (กลุ่ม ${input.scope})` : ''} แก่ ${p.displayName}`,
        body: `โดย ${me.displayName}${as === 'bootstrap' ? ' (ผู้ดูแลระบบ ตั้งผู้ดูแลข้อมูลบุคลากรคนแรก)' : ''}${input.reason ? ` เหตุผล: ${input.reason}` : ''}`,
        link: '/admin/people?tab=grants',
        dedupeKey: `hr-grant:${r!.id}`,
      })
      // The bootstrap is the one grant a Yoda admin makes: the other Yoda admins hear of it too (N6).
      if (as === 'bootstrap') {
        await notifyYodaAdmins(ctx, me.id, {
          title: `ตั้งผู้ดูแลข้อมูลบุคลากรคนแรก: ${p.displayName}`,
          body: `โดย ${me.displayName}${input.reason ? ` เหตุผล: ${input.reason}` : ''} หลังจากนี้มีเพียงผู้ดูแลข้อมูลบุคลากรที่ให้หรือถอนสิทธิ์ HR ได้`,
          dedupeKey: `hr-bootstrap:${r!.id}`,
        })
      }
      return r!
    })
    return reply.status(201).send({ id: row.id, grant: row.grant as HrGrantKind, personId: row.personId })
  })

  app.delete('/hr/grants/:id', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      const tx = ctx.tx
      await lockGrants(tx)
      await grantManager(tx, me)
      const [g] = await tx.select().from(hrGrants).where(and(eq(hrGrants.id, id), isNull(hrGrants.revokedAt)))
      if (!g) throw notFound()
      if (g.grant === 'hr_admin' && (await isLastHrAdmin(tx, g.personId))) throw lastHrAdmin()
      await tx.update(hrGrants).set({ revokedAt: sql`now()`, revokedBy: me.id }).where(eq(hrGrants.id, id))
      const [p] = await tx.select({ name: people.displayName }).from(people).where(eq(people.id, g.personId))
      await audit(tx, { actorId: me.id, action: 'revoke', objectKind: 'grant', objectId: id, subjectPersonId: g.personId, subjectName: p?.name ?? null, before: { grant: g.grant } })
      await notifyHrAdmins(ctx, {
        title: `ถอนสิทธิ์ ${GRANT_LABEL[g.grant as HrGrantKind]} ของ ${p?.name ?? ''}`,
        body: `โดย ${me.displayName}`,
        link: '/admin/people?tab=grants',
        dedupeKey: `hr-revoke:${id}`,
      })
      // The person who lost the grant hears of it too (they are no longer among the admins told above: L-a).
      await notify(ctx, {
        personId: g.personId,
        kind: 'security_alert',
        title: `สิทธิ์ ${GRANT_LABEL[g.grant as HrGrantKind]} ของคุณถูกถอน`,
        body: `โดย ${me.displayName}`,
        link: '/staff/me',
        dedupeKey: `hr-revoke-self:${id}`,
      })
      await notifyIfBootstrapReopens(ctx, me.id)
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
      .where(q.staffId ? or(eq(hrAudit.subjectStaffId, q.staffId), sql`${q.staffId}::uuid = any(${hrAudit.subjectStaffIds})`) : sql`true`)
      .orderBy(desc(hrAudit.createdAt))
      .limit(q.limit)
    // Reading the audit reads what it says about people (L2): audited too, naming the records it showed.
    const staffIds = new Set<string>()
    const personIds = new Set<string>()
    for (const { r } of rows) {
      if (r.subjectStaffId) staffIds.add(r.subjectStaffId)
      if (r.subjectPersonId) personIds.add(r.subjectPersonId)
      for (const x of r.subjectStaffIds) staffIds.add(x)
      for (const x of r.subjectPersonIds) personIds.add(x)
    }
    if (a.profile) staffIds.delete(a.profile.id)
    personIds.delete(request.me.id)
    await audit(db(), { actorId: request.me.id, action: 'view_list', objectKind: 'audit', subjectStaffIds: [...staffIds], subjectPersonIds: [...personIds], after: { count: rows.length, ...(q.staffId && { staffId: q.staffId }) } })
    return rows.map(({ r, actorName }) =>
      HrAuditEntry.parse({
        id: r.id,
        actorName,
        subjectName: r.subjectName,
        subjectCount: r.subjectStaffIds.length || r.subjectPersonIds.length || (r.subjectStaffId || r.subjectPersonId ? 1 : 0),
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
    return runWork(app.deps, { id: request.me.id, kind: 'person' }, (ctx) => importCsv(ctx, request.me, body.csv, body.dryRun, body.commandId))
  })

}
