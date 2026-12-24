import type { TemplateStep, WorkflowTemplateDef } from '@yoda/shared'
import { and, eq, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { events } from '../db/schema.js'

/** How often the item was sent back from step `from` to step `to` (large projects D14). */
export async function sendBackCount(tx: Tx | Db, workItemId: string, from: string, to: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(events)
    .where(
      and(
        eq(events.workItemId, workItemId),
        eq(events.type, 'work_item.sent_back'),
        sql`${events.payload}->>'from' = ${from}`,
        sql`${events.payload}->>'to' = ${to}`,
      ),
    )
  return row?.n ?? 0
}

/**
 * D14: where "ask for changes" on a review or approval may send the work item, or null when the task decides nothing or
 * its step sends nothing back. `targets`: the step's `sendBackTo` steps, in the workflow's order; a phase's own item
 * cannot go back before the repeated step, so those are left out. `auto`: where it goes when the person chose nothing.
 * Only the step's first task (the first the template lists, waiting for nothing in its step) has one: it looks at what
 * the earlier step handed over, so the closest target. Any later task looks at its own step, which is redone in place.
 */
export function reviewSendBack(def: WorkflowTemplateDef, stepKey: string, taskKey: string, isPhase: boolean): { targets: TemplateStep[]; auto: string | null } | null {
  const at = def.steps.findIndex((s) => s.key === stepKey)
  const step = def.steps[at]
  const task = step?.tasks.find((t) => t.key === taskKey)
  if (!step || (task?.type !== 'review' && task?.type !== 'approval')) return null
  const from = isPhase ? def.steps.findIndex((s) => s.repeatPerPhase) : 0
  const targets = def.steps.slice(Math.max(from, 0), at).filter((s) => step.sendBackTo?.includes(s.key))
  if (!targets.length) return null
  const first = step.tasks[0] === task && !task.dependsOn.length
  return { targets, auto: first ? targets.at(-1)!.key : null }
}
