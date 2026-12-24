import type { GuardReason, TaskResult, TemplateStep } from '@yoda/shared'
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { monthUsage } from '../ai/gateway.js'
import type { Tx } from '../db/client.js'
import { projectMembers, projects, tasks, workItemPhases } from '../db/schema.js'
import type { WorkItemRow } from './engine.js'

/**
 * Guard rails of `auto-assign` projects: checks at the two automatic decisions (advancing a step, assigning a
 * task). A tripped guard hands the decision back to the PM as a proposal, with the reason recorded.
 * Every check is a read under the work item lock its caller holds.
 */

export type GuardTrip = { reason: GuardReason; detail?: string }

/** Share of the project's monthly AI budget from which a step with AI tasks waits for the PM. */
export const AI_BUDGET_GUARD_SHARE = 0.8
/** Change requests on one task from which its next attempt and the step advance go to the PM. */
export const REPEATED_REWORK = 2

/** Plain-language reason (Thai: notifications and stored proposal text are Thai, like the rest of core). */
const GUARD_TEXT_TH: Record<GuardReason, string> = {
  rework: 'มีการขอให้แก้ไขงานในขั้นตอนนี้',
  repeated_rework: 'งานถูกส่งกลับให้แก้ไขตั้งแต่ 2 ครั้งขึ้นไป',
  ai_low_confidence: 'AI ไม่มั่นใจในร่างงานหรือขาดข้อมูล',
  high_priority: 'งานมีความสำคัญสูงหรือเร่งด่วน',
  ai_budget: 'งบ AI ของโครงการเดือนนี้ใช้ไปแล้วตั้งแต่ 80%',
  daily_cap: 'ทุกคนที่รับงานนี้ได้ครบจำนวนงานต่อวันแล้ว',
  no_assignee: 'ขั้นตอนถัดไปมีงานที่ไม่มีสมาชิกในบทบาทที่ต้องใช้',
  requester_changes: 'ผู้ขอขอให้แก้ไขงานที่ส่งมอบ',
  workflow_choice: 'ขั้นตอนของงานที่ AI เลือกต้องให้ PM ยืนยัน',
  possible_duplicate: 'อาจซ้ำกับคำขอหรืองานที่มีอยู่แล้ว',
  triage_category: 'คำขอประเภทนี้ PM ขอพิจารณาเองทุกครั้ง',
  triage_capacity: 'มีงานรอเริ่มในโครงการเกินจำนวนที่ PM กำหนด',
}

const DETAIL_LABEL_TH: Partial<Record<GuardReason, string>> = {
  ai_low_confidence: 'ข้อมูลที่ขาด',
  no_assignee: 'บทบาท',
  workflow_choice: 'เหตุผล',
  possible_duplicate: 'คล้ายกับ',
}

export function guardText(trip: GuardTrip): string {
  const base = GUARD_TEXT_TH[trip.reason]
  if (!trip.detail) return base
  const label = DETAIL_LABEL_TH[trip.reason]
  return `${base} (${label ? `${label}: ` : ''}${trip.detail})`
}

/** A rejected attempt that asked for changes (not one rejected by a cancel or a reopen). */
const changesRequested = and(eq(tasks.state, 'rejected'), sql`${tasks.result}->>'decision' = 'changes'`)

/** The task itself and the step's tasks that depend on it (whose change requests send it back). */
const reworkKeys = (step: TemplateStep, key: string) => [key, ...step.tasks.filter((t) => t.dependsOn.includes(key)).map((t) => t.key)]

/**
 * Times the task `key` was sent back in its current (not superseded) round: its own change requests, plus
 * those of the step's tasks that depend on it (a review asking for changes sends its subject back).
 */
export async function reworkCount(tx: Tx, workItemId: string, step: TemplateStep, key: string): Promise<number> {
  const keys = reworkKeys(step, key)
  const rows = await tx
    .select({ key: tasks.templateTaskKey, n: sql<number>`count(*)::int` })
    .from(tasks)
    .where(and(eq(tasks.workItemId, workItemId), isNull(tasks.supersededAt), inArray(tasks.templateTaskKey, keys), changesRequested))
    .groupBy(tasks.templateTaskKey)
  return rows.reduce((sum, r) => sum + r.n, 0)
}

/** The work items of the item's phases that still count (not cancelled). */
async function phaseItems(tx: Tx, workItemId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: workItemPhases.childItemId })
    .from(workItemPhases)
    .where(and(eq(workItemPhases.workItemId, workItemId), ne(workItemPhases.state, 'cancelled')))
  return rows.map((r) => r.id).filter((x): x is string => !!x)
}

/**
 * Evaluated when `step` of an `auto-assign` work item is complete and `next` follows. First match wins, in the
 * order G8, G2, G1, G3, G4, G5, G7; null lets the item advance automatically.
 */
export async function checkAdvanceGuards(
  tx: Tx,
  item: WorkItemRow,
  step: TemplateStep,
  next: TemplateStep,
): Promise<GuardTrip | null> {
  // G8: the requester's latest decision since the item was last reopened asks for changes. An approval they gave after
  // it settles it (the next attempt, or a later sign-off); one given before it, or by a skip rule, does not.
  const [requesterDecision] = await tx.execute<{ decision: string }>(sql`
    SELECT t.result->>'decision' AS decision FROM tasks t
    JOIN events e ON e.task_id = t.id
    WHERE t.work_item_id = ${item.id}
      AND t.role = 'REQUESTER'
      AND (
        (t.state = 'rejected' AND t.result->>'decision' = 'changes' AND e.type = 'task.rejected')
        OR (t.state = 'accepted' AND t.result->>'decision' = 'approve' AND e.type = 'task.accepted'
          AND e.reason IS DISTINCT FROM 'skip_rule')
      )
      AND e.seq > coalesce(
        (SELECT max(r.seq) FROM events r WHERE r.work_item_id = ${item.id} AND r.type = 'work_item.reopened'),
        0
      )
    ORDER BY e.seq DESC
    LIMIT 1
  `)
  if (requesterDecision?.decision === 'changes') return { reason: 'requester_changes' }

  // Development phases: a step its phases ran is their work: the phase items' tasks at the step count too (G1-G3).
  const stepItems = [item.id, ...(step.repeatPerPhase && !item.parentId ? await phaseItems(tx, item.id) : [])]

  // G2 / G1: change requests in this step's current round. G2 counts per task the same way as at assignment
  // (reworkCount: its own change requests plus those of the tasks that depend on it), per item.
  const rejected = await tx
    .select({ itemId: tasks.workItemId, key: tasks.templateTaskKey, n: sql<number>`count(*)::int` })
    .from(tasks)
    .where(and(inArray(tasks.workItemId, stepItems), eq(tasks.stepKey, step.key), isNull(tasks.supersededAt), changesRequested))
    .groupBy(tasks.workItemId, tasks.templateTaskKey)
  if (rejected.length) {
    for (const id of stepItems) {
      const count = new Map(rejected.filter((r) => r.itemId === id).map((r) => [r.key, r.n]))
      const sentBack = (key: string) => reworkKeys(step, key).reduce((n, k) => n + (count.get(k) ?? 0), 0)
      if (step.tasks.some((t) => sentBack(t.key) >= REPEATED_REWORK)) return { reason: 'repeated_rework' }
    }
    return { reason: 'rework' }
  }

  // G3: an accepted AI draft of this step said it was unsure or lacked information.
  const drafts = await tx
    .select({ result: tasks.result })
    .from(tasks)
    .where(
      and(
        inArray(tasks.workItemId, stepItems),
        eq(tasks.stepKey, step.key),
        isNull(tasks.supersededAt),
        eq(tasks.state, 'accepted'),
        eq(tasks.executor, 'ai'),
      ),
    )
  const unsure = drafts.map((d) => d.result as TaskResult | null).filter((r) => r?.confidence === 'low' || !!r?.missing?.length)
  if (unsure.length) {
    const missing = [...new Set(unsure.flatMap((r) => r?.missing ?? []))]
    return missing.length ? { reason: 'ai_low_confidence', detail: missing.join(', ') } : { reason: 'ai_low_confidence' }
  }

  // G4
  if (item.priority === 'high' || item.priority === 'urgent') return { reason: 'high_priority' }

  // G5: spending this month is near the budget and the next step would spend more (noAi projects spend nothing).
  if (next.tasks.some((t) => t.type === 'ai') && !(await projectNoAi(tx, item.projectId))) {
    const usage = await monthUsage(tx, item.projectId)
    if (usage.budgetUsd !== null && usage.costUsd >= usage.budgetUsd * AI_BUDGET_GUARD_SHARE) return { reason: 'ai_budget' }
  }

  // G7: a person's task in the next step whose role nobody in the project holds.
  const needed = [...new Set(next.tasks.filter((t) => t.type !== 'ai' && t.role !== 'REQUESTER').map((t) => t.role))]
  if (needed.length) {
    const members = await tx.select({ roles: projectMembers.roles }).from(projectMembers).where(eq(projectMembers.projectId, item.projectId))
    const held = new Set(members.flatMap((m) => m.roles))
    const missing = needed.filter((r) => !held.has(r))
    if (missing.length) return { reason: 'no_assignee', detail: missing.join(', ') }
  }
  return null
}

async function projectNoAi(tx: Tx, projectId: string): Promise<boolean> {
  const [row] = await tx.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, projectId))
  return row?.noAi ?? false
}
