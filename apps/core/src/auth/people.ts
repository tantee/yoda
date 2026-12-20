import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Config } from '../config.js'
import type { Db, Tx } from '../db/client.js'
import { people } from '../db/schema.js'

export type PersonRow = typeof people.$inferSelect

/** The subset of Keycloak access-token claims the portal relies on. */
export const TokenClaims = z.object({
  sub: z.string().min(1),
  preferred_username: z.string().min(1),
  name: z.string().optional(),
  email: z.string().optional(),
  groups: z.array(z.string()).optional(),
  exp: z.number(),
  /** Seconds since the epoch of the last interactive sign-in (OIDC `auth_time`); recent-auth checks (8.6). */
  auth_time: z.number().optional(),
  /**
   * The employee ID from the organisation's directory (staff directory, D6): Keycloak's `employee_id` user attribute
   * (LDAP federation maps it), put in the access token by the portal client's mapper. Links the person to their staff
   * record; names and emails never do.
   */
  employee_id: z.union([z.string(), z.number()]).optional().transform((v) => (v === undefined ? undefined : String(v).trim() || undefined)),
})
export type TokenClaims = z.infer<typeof TokenClaims>

/**
 * Insert the person on first sight, otherwise refresh profile fields from the token.
 * A single INSERT ... ON CONFLICT so concurrent first requests yield exactly one row.
 * `is_admin` is only set on insert (bootstrap); it is never touched on update.
 */
export async function upsertPersonFromClaims(
  db: Db | Tx,
  claims: TokenClaims,
  config: Config,
): Promise<PersonRow> {
  const username = claims.preferred_username
  const displayName = claims.name?.trim() || username
  const email = claims.email?.trim() || null
  const groupStaff = (claims.groups ?? []).includes(config.staffGroup)
  const [row] = await db
    .insert(people)
    .values({
      keycloakSub: claims.sub,
      username,
      displayName,
      email,
      isAdmin: config.bootstrapAdmins.includes(username),
      lastSeenStaff: groupStaff,
      firstSignInAt: sql`now()`,
    })
    .onConflictDoUpdate({
      target: people.keycloakSub,
      set: {
        username,
        displayName,
        email,
        lastSeenAt: sql`now()`,
        // A person an admin added before their first sign-in: this is it.
        firstSignInAt: sql`coalesce(${people.firstSignInAt}, now())`,
        // Informational only (shown to other staff); authorization recomputes per request.
        lastSeenStaff: sql`coalesce(${people.staffOverride}, ${groupStaff})`,
      },
    })
    .returning()
  if (!row) throw new Error('person upsert returned no row')
  return row
}

/** Staff status from the current token's groups, overridable per person. Never stored. */
export function isStaff(person: PersonRow, claims: TokenClaims, staffGroup: string): boolean {
  return person.staffOverride ?? (claims.groups ?? []).includes(staffGroup)
}
