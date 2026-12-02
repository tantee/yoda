import { SECRETARY_AGENT_DAILY_PERSON, SECRETARY_AGENT_DAILY_PROJECT } from '@yoda/shared'
import { and, eq, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { agentTasks, projects } from '../db/schema.js'
import type { ResolvedPreset } from './presets.js'

const TODAY_START = sql`date_trunc('day', now() at time zone 'Asia/Bangkok') at time zone 'Asia/Bangkok'`

/** Tasks the secretary started without a click today (Asia/Bangkok): in the project, and for the person. */
export async function secretaryStartsToday(db: Db | Tx, projectId: string, personId: string): Promise<{ project: number; person: number }> {
  const [row] = await db
    .select({
      project: sql<number>`count(*) filter (where ${agentTasks.projectId} = ${projectId})::int`,
      person: sql<number>`count(*) filter (where ${agentTasks.createdBy} = ${personId})::int`,
    })
    .from(agentTasks)
    .where(and(eq(agentTasks.origin, 'secretary'), eq(agentTasks.autoStarted, true), sql`${agentTasks.createdAt} >= ${TODAY_START}`))
  return { project: Number(row?.project ?? 0), person: Number(row?.person ?? 0) }
}

export type SecretaryStart = { start: true } | { start: false; why: 'propose_project' | 'web' | 'daily_cap' }

/**
 * D12: does a task the secretary proposes start at once? In a `propose` project never (always a card). In an
 * `auto-assign` project only a read-only task without the web (agent tasks never write in this phase; the secretary
 * can never grant repo write), within the daily caps: 5 per project and 3 per person. Otherwise a card.
 */
export async function secretaryMayStart(
  db: Db | Tx,
  input: { projectId: string; personId: string; web: boolean; preset: Pick<ResolvedPreset, 'outputs'> },
): Promise<SecretaryStart> {
  const [p] = await db.select({ autonomy: projects.autonomy }).from(projects).where(eq(projects.id, input.projectId))
  if (p?.autonomy !== 'auto-assign') return { start: false, why: 'propose_project' }
  if (input.web) return { start: false, why: 'web' }
  const n = await secretaryStartsToday(db, input.projectId, input.personId)
  if (n.project >= SECRETARY_AGENT_DAILY_PROJECT || n.person >= SECRETARY_AGENT_DAILY_PERSON) return { start: false, why: 'daily_cap' }
  return { start: true }
}
