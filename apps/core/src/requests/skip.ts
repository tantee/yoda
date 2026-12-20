import { ProjectTriage, type GuardReason, type IntakeTriage } from '@yoda/shared'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { monthUsage } from '../ai/gateway.js'
import type { Db, Tx } from '../db/client.js'
import { projects, workflowTemplates, workItems } from '../db/schema.js'
import { AI_BUDGET_GUARD_SHARE } from '../work/guards.js'

/**
 * Request triage phase B, §5: when a request may skip triage (D13: the AI takes it on itself in an auto-assign project).
 * Every rule must hold; the first that fails is the reason the request waits in the inbox instead (shown to the team).
 * These come after the intake's own gates (heldReason, the workflow choice) and before nothing else:
 *
 * 3. `possible_duplicate`: no open request or active work item at or above the "similar" score;
 * 4. `triage_category`: the category is not one the PM always reviews;
 * 5. `triage_capacity`: fewer than the PM's limit of work items wait in their first step (no limit when empty);
 * 6. `ai_budget`: the project's AI spending this month is under 80 % of its budget.
 */

type Conn = Db | Tx
export type SkipTrip = { reason: Extract<GuardReason, 'possible_duplicate' | 'triage_category' | 'triage_capacity' | 'ai_budget'>; detail?: string }

/** Active work items of the project still in their workflow's first step (waiting to start). */
export async function waitingInFirstStep(db: Conn, projectId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(workItems)
    .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
    .where(and(eq(workItems.projectId, projectId), eq(workItems.state, 'active'), isNull(workItems.parentId), sql`${workItems.currentStepKey} = ${workflowTemplates.definition}->'steps'->0->>'key'`))
  return row?.n ?? 0
}

export async function skipTrip(db: Conn, projectId: string, requestType: string | null, triage: IntakeTriage | null): Promise<SkipTrip | null> {
  // 3. A possible duplicate or a similar item (a declined me-too is still similar: the PM looks at the pair).
  if (triage?.similar) return { reason: 'possible_duplicate', detail: triage.similar.title }
  const [p] = await db.select({ triage: projects.triage, noAi: projects.noAi }).from(projects).where(eq(projects.id, projectId))
  const settings = ProjectTriage.parse(p?.triage ?? {})
  // 4. A category the PM always reviews.
  if (requestType && settings.alwaysReview.includes(requestType)) return { reason: 'triage_category', detail: requestType }
  // 5. Too much work waiting to start.
  if (settings.maxWaiting !== null && (await waitingInFirstStep(db, projectId)) >= settings.maxWaiting) return { reason: 'triage_capacity', detail: String(settings.maxWaiting) }
  // 6. The AI budget guard ("do not send to AI" projects spend nothing).
  if (!p?.noAi) {
    const usage = await monthUsage(db, projectId)
    if (usage.budgetUsd !== null && usage.costUsd >= usage.budgetUsd * AI_BUDGET_GUARD_SHARE) return { reason: 'ai_budget' }
  }
  return null
}
