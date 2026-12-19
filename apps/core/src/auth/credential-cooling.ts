import { ACCOUNT_SET_COOLING_DAYS } from '@yoda/shared'
import { and, eq, isNull, or, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { accountCredentialSets, people } from '../db/schema.js'

/**
 * Was the person's sign-in set by somebody else from Admin → People (added, or a temporary password typed for them)
 * within `ACCOUNT_SET_COOLING_DAYS` (1.104.0 security re-review R4)? Then the administrator who set it could be
 * signing in as them, and the people an approval needs could be one. Such a person is not counted as an approver at
 * all until then, whoever else approves: production infra changes (D7, `approvalRight`), server plans (O4,
 * `approvePlan`), the after-the-fact review of emergency and unapproved changes, and the HR four-eyes rules (1.75.0:
 * verifying and re-verifying certifications, being granted HR admin; re-review 2 of 1.104.0, N1).
 */
export async function credentialCooling(db: Db | Tx, personId: string): Promise<boolean> {
  const [hit] = await db
    .select({ id: accountCredentialSets.id })
    .from(accountCredentialSets)
    .innerJoin(people, eq(people.keycloakSub, accountCredentialSets.keycloakSub))
    .where(
      and(
        eq(people.id, personId),
        sql`${accountCredentialSets.at} > now() - make_interval(days => ${ACCOUNT_SET_COOLING_DAYS})`,
        or(isNull(accountCredentialSets.setBy), sql`${accountCredentialSets.setBy} <> ${personId}`),
      ),
    )
    .limit(1)
  return !!hit
}

/**
 * Did `setterId` set `personId`'s sign-in from Admin → People within `ACCOUNT_SET_COOLING_DAYS` (1.104.0 re-review 2,
 * N2)? For an approval that needs the requester and one other person: the approver may not be the administrator who
 * typed the requester's password (or added the requester), since both could then be the approver.
 */
export async function credentialSetBy(db: Db | Tx, personId: string, setterId: string): Promise<boolean> {
  const [hit] = await db
    .select({ id: accountCredentialSets.id })
    .from(accountCredentialSets)
    .innerJoin(people, eq(people.keycloakSub, accountCredentialSets.keycloakSub))
    .where(
      and(
        eq(people.id, personId),
        sql`${accountCredentialSets.at} > now() - make_interval(days => ${ACCOUNT_SET_COOLING_DAYS})`,
        eq(accountCredentialSets.setBy, setterId),
      ),
    )
    .limit(1)
  return !!hit
}
