import { unitSubtree, type Me, type OrgUnitList, type Todo, type UnitRef } from '@yoda/shared'
import { asc, eq, inArray, isNotNull } from 'drizzle-orm'
import { HttpError } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { orgUnits, projects, staffProfiles } from '../db/schema.js'

type Conn = Db | Tx
type UnitRow = typeof orgUnits.$inferSelect

/**
 * 1.110.0, the project's owning unit: who owns a project in the department/unit tree (`org_units`, kept by HR
 * admins). These helpers read the tree; the routes decide who may set it (a PM of the project or an admin).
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

/** A person's staff unit when it is open (the default owner of a project they create); null otherwise. */
export async function openStaffUnitOf(db: Conn, personId: string): Promise<string | null> {
  const [row] = await db
    .select({ unitId: orgUnits.id, activeTo: orgUnits.activeTo })
    .from(staffProfiles)
    .innerJoin(orgUnits, eq(orgUnits.id, staffProfiles.orgUnitId))
    .where(eq(staffProfiles.personId, personId))
  return row && row.activeTo === null ? row.unitId : null
}

/** A unit someone picks for a project: it exists (422 `unknown_unit`) and is open (422 `unit_closed`). */
export async function requireOpenUnit(db: Conn, unitId: string): Promise<void> {
  const [u] = await db.select({ activeTo: orgUnits.activeTo }).from(orgUnits).where(eq(orgUnits.id, unitId))
  if (!u) throw new HttpError(422, { error: 'bad_request', reason: 'unknown_unit' })
  if (u.activeTo !== null) throw new HttpError(422, { error: 'bad_request', reason: 'unit_closed' })
}

/** The unit and all its sub-units: what a `?unit=` filter keeps. An unknown unit gives an empty set. */
export async function unitScope(db: Conn, unitId: string): Promise<Set<string>> {
  const all = await db.select({ id: orgUnits.id, parentId: orgUnits.parentId }).from(orgUnits)
  return unitSubtree(all, unitId)
}

/** `GET /org-units`: the tree for the picker and the filters, and the reader's own open staff unit. */
export async function listOrgUnits(db: Conn, me: Me): Promise<OrgUnitList> {
  const rows = await db.select().from(orgUnits).orderBy(asc(orgUnits.code))
  return { units: rows.map((u) => ({ ...toUnitRef(u), parentId: u.parentId })), mine: await openStaffUnitOf(db, me.id) }
}

/** The projects owned by the unit or one of its sub-units (any status; the caller's own rules decide what is seen). */
export async function projectsOfUnit(db: Conn, unitId: string): Promise<Set<string>> {
  const scope = await unitScope(db, unitId)
  if (!scope.size) return new Set()
  const rows = await db.select({ id: projects.id, unit: projects.ownerUnitId }).from(projects).where(isNotNull(projects.ownerUnitId))
  return new Set(rows.filter((r) => scope.has(r.unit!)).map((r) => r.id))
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
