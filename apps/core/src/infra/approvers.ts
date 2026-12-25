import type { Me, RequestApprovers } from '@yoda/shared'
import { and, eq, inArray, ne, or, sql } from 'drizzle-orm'
import { credentialCooling } from '../auth/credential-cooling.js'
import type { Db, Tx } from '../db/client.js'
import { infraAssetProjects, people, projectMembers } from '../db/schema.js'
import { meFromPerson } from '../runners/records.js'

/** Who could approve: the request dialog (1.125.0) and a server plan that waits (1.126.0) ask the same question. */

type Conn = Db | Tx

/** The projects that own any of these assets. */
export async function projectsOwning(db: Conn, assetIds: string[]): Promise<string[]> {
  const rows = await db.selectDistinct({ id: infraAssetProjects.projectId }).from(infraAssetProjects).where(and(inArray(infraAssetProjects.assetId, assetIds), eq(infraAssetProjects.relation, 'owns')))
  return rows.map((r) => r.id)
}

/** Staff whose account works, among admins, infra operators, these people and the members of these projects; never `exceptId` (the requester). */
export async function candidates(db: Conn, exceptId: string | null, projectIds: string[], personIds: string[] = []): Promise<Me[]> {
  const rows = await db
    .select()
    .from(people)
    .where(
      and(
        exceptId ? ne(people.id, exceptId) : undefined,
        sql`${people.accountDisabledAt} is null`,
        or(
          eq(people.isAdmin, true),
          eq(people.isInfraOperator, true),
          personIds.length ? inArray(people.id, personIds) : undefined,
          projectIds.length ? inArray(people.id, db.select({ id: projectMembers.personId }).from(projectMembers).where(inArray(projectMembers.projectId, projectIds))) : undefined,
        ),
      ),
    )
    .orderBy(people.displayName)
  return rows.map(meFromPerson).filter((p) => p.isStaff)
}

/** Those who may approve, those who may not yet, and what all of them together would still leave open. */
export async function approversOf<T>(db: Conn, who: Me[], right: (p: Me) => Promise<T | null>, missing: (all: { me: Me; right: T }[]) => string[]): Promise<RequestApprovers> {
  const can: { me: Me; right: T }[] = []
  const cooling: string[] = []
  for (const p of who) {
    const r = await right(p)
    if (!r) continue
    if (await credentialCooling(db, p.id)) cooling.push(p.displayName)
    else can.push({ me: p, right: r })
  }
  return { names: can.map((c) => c.me.displayName), cooling, missing: missing(can) }
}
