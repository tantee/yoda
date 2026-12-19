import { Person, PersonPatch } from '@yoda/shared'
import { and, asc, eq, ne, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { lastAdmin, notFound, requireAdmin, requireStaff } from '../auth/plugin.js'
import { infraOpsAudit, people } from '../db/schema.js'
import { syncSharedSpace } from '../projects/shared-space.js'

type PersonRow = typeof people.$inferSelect

/**
 * `admin`: the reader is an admin, who also gets the Keycloak user id (Admin → People links to the console) and who is
 * an infra operator.
 */
export function toPerson(row: PersonRow, opts: { admin?: boolean } = {}): Person {
  return Person.parse({
    id: row.id,
    username: row.username,
    displayName: row.displayName,
    email: row.email,
    isAdmin: row.isAdmin,
    // Other people's staff status can't come from a token: use the last one we saw.
    isStaff: row.isAdmin || (row.staffOverride ?? row.lastSeenStaff),
    skills: row.skills,
    staffOverride: row.staffOverride,
    signedIn: row.firstSignInAt !== null,
    // Who holds vault rights is for admins only (it names the people worth phishing).
    ...(opts.admin ? { keycloakId: row.keycloakSub, isInfraOperator: row.isInfraOperator } : {}),
  })
}

const IdParams = z.object({ id: z.string().uuid() })

export function peopleRoutes(app: FastifyInstance): void {
  app.get('/people', async (request) => {
    requireStaff(request)
    const rows = await app.deps.db.select().from(people).orderBy(asc(people.displayName))
    return rows.map((r) => toPerson(r, { admin: request.me.isAdmin }))
  })

  app.patch('/people/:id', async (request) => {
    requireAdmin(request)
    const { id } = IdParams.parse(request.params)
    const patch = PersonPatch.parse(request.body)
    const set: Partial<typeof people.$inferInsert> = {}
    if (patch.skills !== undefined) set.skills = patch.skills
    if (patch.staffOverride !== undefined) set.staffOverride = patch.staffOverride
    if (patch.isAdmin !== undefined) set.isAdmin = patch.isAdmin
    if (patch.isInfraOperator !== undefined) set.isInfraOperator = patch.isInfraOperator
    const row = await app.deps.db.transaction(async (tx) => {
      if (patch.isAdmin === false) {
        // Serialize admin demotions so concurrent requests can't both pass the check.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('people:admin-change'))`)
        const [other] = await tx
          .select({ id: people.id })
          .from(people)
          .where(and(eq(people.isAdmin, true), ne(people.id, id)))
          .limit(1)
        if (!other) {
          const [target] = await tx.select({ isAdmin: people.isAdmin }).from(people).where(eq(people.id, id))
          if (target?.isAdmin) throw lastAdmin()
        }
      }
      const [before] = patch.isInfraOperator !== undefined ? await tx.select({ on: people.isInfraOperator }).from(people).where(eq(people.id, id)).for('update') : []
      const [r] =
        Object.keys(set).length > 0
          ? await tx.update(people).set(set).where(eq(people.id, id)).returning()
          : await tx.select().from(people).where(eq(people.id, id))
      // The audit row lands with the change itself (same transaction): no grant without its record.
      if (r && patch.isInfraOperator !== undefined && before && before.on !== patch.isInfraOperator) {
        await tx.insert(infraOpsAudit).values({
          actorId: request.me.id,
          actorKind: 'person',
          action: patch.isInfraOperator ? 'infra.operator.granted' : 'infra.operator.removed',
          summary: `${r.displayName}: ${patch.isInfraOperator ? 'เป็นผู้ดูแลโครงสร้างพื้นฐาน' : 'เลิกเป็นผู้ดูแลโครงสร้างพื้นฐาน'}`,
          payload: { personId: r.id },
        })
      }
      return r
    })
    if (!row) throw notFound()
    // Staff or administrator status changed: the shared space follows (joins, leaves, coordinator steps down).
    if (patch.staffOverride !== undefined || patch.isAdmin !== undefined) await syncSharedSpace(app.deps, id)
    return toPerson(row, { admin: true })
  })
}
