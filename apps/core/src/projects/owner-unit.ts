import { unitSubtree, type Me, type OrgUnitList, type OwnerUnitBackfill, type Todo, type UnitRef } from '@yoda/shared'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { HttpError } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { orgUnits, projects, staffProfiles } from '../db/schema.js'
import { hrAccess, hrAdminNames, staffModuleOn } from '../staff/service.js'
import { recordEvent, type WorkCtx } from '../work/context.js'

type Conn = Db | Tx
type UnitRow = typeof orgUnits.$inferSelect

/**
 * 1.108.0, the project's owning unit: who owns a project in the department/unit tree (`org_units`, kept by HR
 * admins). These helpers read the tree; the routes decide who may set it (a PM of the project or an admin).
 *
 * The tree and the staff records are HR's: while the department keeps the staff module off (Admin → People, the
 * switch `department_settings.staff_module`) no unit is offered and no staff record picks a default (security review
 * of PR #218, L1). With it on, every staff member reads the units' codes and names (the chips and the filters need
 * them), never who belongs to which unit.
 */

export const toUnitRef = (u: Pick<UnitRow, 'id' | 'code' | 'nameTh' | 'nameEn' | 'activeTo'>): UnitRef => ({
  id: u.id,
  code: u.code,
  nameTh: u.nameTh,
  nameEn: u.nameEn,
  closed: u.activeTo !== null,
})

/** The units named by `ids` (closed ones too, for history), by id. */
export async function unitRefs(db: Conn, ids: readonly (string | null)[]): Promise<Map<string, UnitRef>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))]
  if (!unique.length) return new Map()
  const rows = await db.select().from(orgUnits).where(inArray(orgUnits.id, unique))
  return new Map(rows.map((u) => [u.id, toUnitRef(u)]))
}

/**
 * A person's staff unit when it is open and they still work here (the default owner of a project they create); null
 * otherwise, and always null while the staff module is off (review of PR #218, L1, L2).
 */
export async function openStaffUnitOf(db: Conn, personId: string): Promise<string | null> {
  if (!(await staffModuleOn(db))) return null
  const [row] = await db
    .select({ unitId: orgUnits.id, activeTo: orgUnits.activeTo })
    .from(staffProfiles)
    .innerJoin(orgUnits, eq(orgUnits.id, staffProfiles.orgUnitId))
    .where(and(eq(staffProfiles.personId, personId), eq(staffProfiles.employment, 'active')))
  return row && row.activeTo === null ? row.unitId : null
}

/**
 * A unit someone picks for a project: it exists (422 `unknown_unit`) and is open (422 `unit_closed`). Inside a
 * transaction the row is held `FOR SHARE` until the project is written, so an HR admin closing or deleting the unit
 * meanwhile waits instead of turning the save into a 500 (review of PR #218, N3).
 */
export async function requireOpenUnit(tx: Tx, unitId: string): Promise<void> {
  const [u] = await tx.select({ activeTo: orgUnits.activeTo }).from(orgUnits).where(eq(orgUnits.id, unitId)).for('share')
  if (!u) throw new HttpError(422, { error: 'bad_request', reason: 'unknown_unit' })
  if (u.activeTo !== null) throw new HttpError(422, { error: 'bad_request', reason: 'unit_closed' })
}

/** The unit and all its sub-units: what a `?unit=` filter keeps. An unknown unit gives an empty set. */
export async function unitScope(db: Conn, unitId: string): Promise<Set<string>> {
  const all = await db.select({ id: orgUnits.id, parentId: orgUnits.parentId }).from(orgUnits)
  return unitSubtree(all, unitId)
}

/** `GET /org-units`: the tree for the picker and the filters, and the reader's own open staff unit; none with the staff module off. */
export async function listOrgUnits(db: Conn, me: Me): Promise<OrgUnitList> {
  // 1.113.4: the state says why the list is empty, so the portal can say what to do (the filter used to hide).
  if (!(await staffModuleOn(db))) return { units: [], mine: null, state: 'module_off', canAdd: false, hrAdmins: [] }
  // 1.113.6: who may add a unit from the picker, and who to ask otherwise.
  const [rows, canAdd, hrAdmins] = await Promise.all([db.select().from(orgUnits).orderBy(asc(orgUnits.code)), mayAddUnits(db, me), hrAdminNames(db)])
  if (!rows.length) return { units: [], mine: null, state: 'no_units', canAdd, hrAdmins }
  return { units: rows.map((u) => ({ ...toUnitRef(u), parentId: u.parentId })), mine: await openStaffUnitOf(db, me.id), state: 'ready', canAdd, hrAdmins }
}

/** 1.113.6: an admin (with or without a staff record) or an HR admin may add a unit from the owning-unit picker. */
export async function mayAddUnits(db: Conn, me: Me): Promise<boolean> {
  return me.isAdmin || (await hrAccess(db, me)).hrAdmin
}

/**
 * 1.113.4: the 0116 backfill again, on demand (an admin's "fill from PMs", and when the staff module is switched on).
 * The upgrade filled units only if the staff module was already on and HR already kept the PMs' records, so a
 * department that turned it on later had every project without a unit. A project without one gets its PMs' unit
 * when every PM has an active staff record in the same open unit; each fill is recorded like a PM's change
 * (`project.owner_unit_changed`, from null). Nothing while the module is off.
 */
export async function backfillOwnerUnits(ctx: WorkCtx): Promise<OwnerUnitBackfill> {
  const { tx } = ctx
  if (!(await staffModuleOn(tx))) {
    const [n] = await tx.select({ n: sql<number>`count(*)::int` }).from(projects).where(isNull(projects.ownerUnitId))
    return { filled: 0, left: n?.n ?? 0 }
  }
  const filled = await tx.execute<{ id: string; unit_id: string }>(sql`
    UPDATE "projects" AS p SET "owner_unit_id" = x.unit_id
    FROM (
      SELECT pm.project_id, (array_agg(sp.org_unit_id))[1] AS unit_id
      FROM "project_members" pm
      LEFT JOIN "staff_profiles" sp ON sp.person_id = pm.person_id AND sp.employment = 'active'
      WHERE 'PM' = ANY (pm.roles)
      GROUP BY pm.project_id
      HAVING count(*) = count(sp.org_unit_id) AND count(DISTINCT sp.org_unit_id) = 1
    ) AS x
    JOIN "org_units" u ON u.id = x.unit_id AND u.active_to IS NULL
    WHERE p.id = x.project_id AND p.owner_unit_id IS NULL
    RETURNING p.id, x.unit_id
  `)
  for (const r of filled) {
    await recordEvent(ctx, { type: 'project.owner_unit_changed', projectId: r.id, workItemId: null, taskId: null, payload: { from: null, to: r.unit_id } })
  }
  const [n] = await tx.select({ n: sql<number>`count(*)::int` }).from(projects).where(isNull(projects.ownerUnitId))
  return { filled: filled.length, left: n?.n ?? 0 }
}

/** The projects owned by the unit or one of its sub-units (any status; the caller's own rules decide what is seen). */
export async function projectsOfUnit(db: Conn, unitId: string): Promise<Set<string>> {
  const scope = await unitScope(db, unitId)
  if (!scope.size) return new Set()
  const rows = await db.select({ id: projects.id }).from(projects).where(inArray(projects.ownerUnitId, [...scope]))
  return new Set(rows.map((r) => r.id))
}

/** The to-do list kept to rows of `keep`'s projects (a proposal without a project goes too). */
export function todoOfProjects(todo: Todo, keep: Set<string>): Todo {
  const has = (id: string | null | undefined) => !!id && keep.has(id)
  // 1.106.0's "working with others" rows and what is new on each (by task id).
  const withOthers = todo.withOthers.filter((t) => has(t.projectId))
  const keptTeam = new Set(withOthers.map((t) => t.id))
  return {
    tasks: todo.tasks.filter((t) => has(t.projectId)),
    confirmations: todo.confirmations.filter((t) => has(t.projectId)),
    proposals: todo.proposals.filter((p) => has(p.projectId)),
    awaitingAdvance: todo.awaitingAdvance.filter((w) => has(w.projectId)),
    workItems: Object.fromEntries(Object.entries(todo.workItems).filter(([, w]) => has(w.projectId))),
    projectNames: Object.fromEntries(Object.entries(todo.projectNames).filter(([id]) => has(id))),
    withOthers,
    team: Object.fromEntries(Object.entries(todo.team).filter(([taskId]) => keptTeam.has(taskId))),
  }
}
