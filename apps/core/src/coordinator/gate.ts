import type { OutsideTasks } from '@yoda/shared'
import { and, eq, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { coordinatorLog, coordinatorStates, departmentSettings, projects, workItemPhases, workItems } from '../db/schema.js'
import { sensitiveDefectIds } from '../defects/ai-view.js'
import type { WorkCtx } from '../work/context.js'

/**
 * Coordinator phase C (D3): the person's code review of a phase waits for the independent review ("before the
 * person's code review"). The engine asks `reviewGateHolds` before it opens a review task that rests on an AI code
 * attempt of a phase item: the gate is about that one attempt and holds while the coordinator watches the parent item
 * (not paused, no kill switch, not sensitive). It opens (`openReviewGate` in review.ts, then the engine opens the review
 * task) when the review finds nothing blocking, the rounds are used up and a person chose their review, a planner skips
 * it, no reviewer runner takes it in time, or the review cannot run or the coordinator stops. A noAi project never holds
 * it: the gate is recorded open with `no_ai`, so the panel and the task say why. The independent review never counts as
 * the person's review; their review task is the usual one, opened late.
 *
 * Imports nothing from the engine (the engine imports this).
 */

type Conn = Db | Tx
type ItemLike = { id: string; projectId: string; parentId: string | null; outsideTasks: OutsideTasks }
type CodeAttempt = { id: string; state: string; executor: string; templateTaskKey: string }

/** Why the coordinator would not hold a gate for the parent item now (null: it watches and may hold). */
async function notWatching(db: Conn, parentId: string, projectId: string, childId?: string): Promise<'off' | 'no_ai' | null> {
  const [d] = await db.select({ c: departmentSettings.coordinator }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  if (d?.c?.killSwitch) return 'off'
  const [p] = await db.select({ status: projects.status, c: projects.coordinator, noAi: projects.noAi }).from(projects).where(eq(projects.id, projectId))
  if (!p || p.status !== 'active' || !p.c?.enabled) return 'off'
  const [parent] = await db.select({ state: workItems.state, parentId: workItems.parentId }).from(workItems).where(eq(workItems.id, parentId))
  if (!parent || parent.state !== 'active' || parent.parentId) return 'off'
  if ((await sensitiveDefectIds(db, [parentId, ...(childId ? [childId] : [])])).size) return 'off'
  const [s] = await db.select({ pausedAt: coordinatorStates.pausedAt }).from(coordinatorStates).where(eq(coordinatorStates.workItemId, parentId))
  if (s?.pausedAt) return 'off'
  if (p.noAi) return 'no_ai'
  return null
}

/**
 * Called by the engine (the phase item locked) before it opens `review` tasks resting on the code attempt `code`.
 * True: the review task waits. A new code attempt closes the gate again (each attempt is reviewed before people).
 */
export async function reviewGateHolds(ctx: WorkCtx, item: ItemLike, code: CodeAttempt): Promise<boolean> {
  // Code handed back from a code agent is reviewed as a runner's is (code-agent-handoff.md §4.7); other people's code is not.
  if (!item.parentId || code.state !== 'accepted' || (code.executor !== 'ai' && !item.outsideTasks[code.templateTaskKey])) return false
  const [phase] = await ctx.tx.select().from(workItemPhases).where(eq(workItemPhases.childItemId, item.id))
  if (!phase || phase.state !== 'running' || phase.manualAt) return false
  if (phase.reviewGateTaskId === code.id) return !!phase.reviewGateHeldAt && !phase.reviewGateOpenedAt
  const why = await notWatching(ctx.tx, item.parentId, item.projectId, item.id)
  if (why === 'off') return false
  const now = new Date()
  await ctx.tx
    .update(workItemPhases)
    .set({
      reviewGateTaskId: code.id,
      reviewGateHeldAt: why ? null : now,
      reviewGateOpenedAt: why ? now : null,
      reviewGateReason: why,
      reviewGateBy: null,
      reviewGateNote: null,
      updatedAt: sql`now()`,
    })
    .where(eq(workItemPhases.id, phase.id))
  if (why === 'no_ai') {
    // No AI review in this project: the person's review opens at once, and the log says why.
    await ctx.tx.insert(coordinatorLog).values({ workItemId: item.parentId, phaseId: phase.id, kind: 'system', code: 'review_gate', level: 'info', params: { reason: 'no_ai' } })
    return false
  }
  ctx.jobs.push({ name: 'coordinator-tick', id: item.parentId })
  return true
}

/** Phase items whose person's review waits for the independent review (the tidy-up opens them when it stops). */
export async function itemsWithHeldGates(db: Conn): Promise<string[]> {
  const rows = await db
    .selectDistinct({ id: workItemPhases.workItemId })
    .from(workItemPhases)
    .where(and(sql`${workItemPhases.reviewGateHeldAt} is not null`, sql`${workItemPhases.reviewGateOpenedAt} is null`))
  return rows.map((r) => r.id)
}
