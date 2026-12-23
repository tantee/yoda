import { ACTIVE_TASK_STATES, type Me, type PolicyTag, type WorkflowSwitchResult, type WorkItemSwitchWorkflow } from '@yoda/shared'
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import { phasePlans, tasks, workflowChoices, workflowTemplates, workItemPhases, workItems } from '../db/schema.js'
import { createProposal, supersedePending } from '../proposals/service.js'
import { recordEvent, type WorkCtx } from '../work/context.js'
import { definitionOf, isPmOrAdmin, lockItem, memberRoles, progressWorkItem } from '../work/engine.js'
import { floorGaps, requiredTags } from './policy.js'
import { projectWorkflows, recordChoice } from './select.js'
import { dropTaskDrafts } from '../work/drafts.js'
import { requireActiveProject } from '../projects/access.js'

/**
 * Moving a work item to another workflow (workflow library D9). A PM or admin switches it at once; a project member
 * or the item's requester asks, which is a `switch_workflow` proposal for the PMs.
 *
 * - Finished work stays in the timeline under the old workflow.
 * - An accepted task carries over only when the new workflow has a task with the same key, type and role, and it is
 *   not an approval or review: approvals and reviews are never carried to another workflow.
 * - The new workflow must keep every policy floor the item needs (D5): the current workflow's tags, the floors of the
 *   request type it was filed as and of its words; otherwise 422 `policy_floor`.
 * - The item resumes at the first step of the new workflow whose tasks were not all carried.
 */
export async function switchWorkflow(
  ctx: WorkCtx,
  me: Me,
  workItemId: string,
  input: WorkItemSwitchWorkflow,
  opts: { asRequester?: boolean } = {},
): Promise<WorkflowSwitchResult> {
  const { tx } = ctx
  const item = await lockItem(tx, workItemId)
  await requireActiveProject(tx, item.projectId)
  if (item.state !== 'active') throw invalidState()
  // Development phases: a phase item runs its work item's workflow; a work item whose phases started keeps it (their
  // items run it). A plan not started yet goes with the old workflow (below).
  if (item.parentId) throw new HttpError(422, { error: 'invalid_state', reason: 'phase_item' })
  const [started] = await tx.select({ id: workItemPhases.id }).from(workItemPhases).where(and(eq(workItemPhases.workItemId, item.id), isNotNull(workItemPhases.childItemId))).limit(1)
  if (started) throw new HttpError(422, { error: 'invalid_state', reason: 'phases_started' })
  const pm = !opts.asRequester && (await isPmOrAdmin(tx, me, item.projectId))
  if (!pm && item.requesterId !== me.id && !(await memberRoles(tx, item.projectId, me.id))) throw notFound()

  const [current] = await tx.select({ key: workflowTemplates.key }).from(workflowTemplates).where(eq(workflowTemplates.id, item.templateId))
  if (!current) throw notFound()
  if (current.key === input.templateKey) throw new HttpError(422, { error: 'invalid_state', reason: 'same_workflow' })
  const pw = await projectWorkflows(tx, item.projectId)
  const target = pw.templates.get(input.templateKey)
  if (!target) throw new HttpError(422, { error: 'invalid_state', reason: 'workflow_not_offered' })
  const old = await definitionOf(tx, item)
  // Every floor the item has ever needed stays (D5): the current workflow's tags, its request type's and its words'.
  const required = [
    ...new Set<PolicyTag>([...(old.policyTags ?? []), ...requiredTags({ type: item.requestType, text: `${item.title}\n${item.description}` }, pw.typeFloors)]),
  ].sort()
  const gaps = floorGaps(target.def, required, pw.clinical)
  if (gaps.length) throw new HttpError(422, { error: 'invalid_state', reason: 'policy_floor', missing: gaps })

  if (!pm) {
    if (!me.isStaff && item.requesterId !== me.id) throw forbidden()
    const proposalId = await createProposal(
      { ...ctx, actorKind: 'person' },
      {
        projectId: item.projectId,
        workItemId,
        kind: 'switch_workflow',
        summary: `เปลี่ยนขั้นตอนงาน: ${old.name.th} → ${target.def.name.th}`,
        reason: input.reason,
        payload: { fromKey: current.key, templateKey: input.templateKey, reason: input.reason },
        onBehalfOf: me.id,
      },
    )
    return { outcome: 'proposed', proposalId, carried: [] }
  }

  const rows = await tx.select().from(tasks).where(eq(tasks.workItemId, workItemId))
  // Latest current attempt per task key.
  const latest = new Map<string, (typeof rows)[number]>()
  for (const r of rows) {
    if (r.supersededAt) continue
    const cur = latest.get(r.templateTaskKey)
    if (!cur || r.attempt > cur.attempt) latest.set(r.templateTaskKey, r)
  }
  const stepOf = new Map<string, string>()
  const targetTask = new Map(target.def.steps.flatMap((s) => s.tasks.map((t) => { stepOf.set(t.key, s.key); return [t.key, t] as const })))
  const carried = [...latest.values()]
    .filter((r) => {
      const t = targetTask.get(r.templateTaskKey)
      return r.state === 'accepted' && t && t.type === r.type && t.role === r.role && r.type !== 'approval' && r.type !== 'review'
    })
    .map((r) => r)
  const carriedIds = new Set(carried.map((r) => r.id))
  const carriedKeys = new Set(carried.map((r) => r.templateTaskKey))

  // Everything in play under the old workflow stops; nothing old counts toward the new one except the carried tasks.
  const rejected = await tx
    .update(tasks)
    .set({ state: 'rejected', updatedAt: sql`now()` })
    .where(and(eq(tasks.workItemId, workItemId), inArray(tasks.state, [...ACTIVE_TASK_STATES])))
    .returning({ id: tasks.id })
  rejected.sort((a, b) => a.id.localeCompare(b.id))
  await dropTaskDrafts(tx, rejected.map((r) => r.id))
  for (const r of rejected) await recordEvent(ctx, { type: 'task.rejected', projectId: item.projectId, workItemId, taskId: r.id, reason: 'workflow_switched' })
  const keep = [...carriedIds]
  const notCarried = keep.length ? sql`${tasks.id} not in (${sql.join(keep.map((id) => sql`${id}::uuid`), sql`, `)})` : sql`true`
  // The attempts left behind stay readable under the workflow they were made in.
  await tx
    .update(tasks)
    .set({ templateId: item.templateId })
    .where(and(eq(tasks.workItemId, workItemId), isNull(tasks.templateId), notCarried))
  await tx
    .update(tasks)
    .set({ supersededAt: sql`now()` })
    .where(
      and(
        eq(tasks.workItemId, workItemId),
        isNull(tasks.supersededAt),
        notCarried,
      ),
    )
  for (const r of carried) await tx.update(tasks).set({ stepKey: stepOf.get(r.templateTaskKey)! }).where(eq(tasks.id, r.id))
  await supersedePending(ctx, workItemId, 'step_advance')
  // Step suggestions were for the old workflow's steps; its adaptations are dropped with it.
  await supersedePending(ctx, workItemId, 'adapt_steps')

  const resume = target.def.steps.find((s) => !s.tasks.every((t) => carriedKeys.has(t.key))) ?? target.def.steps[target.def.steps.length - 1]!
  // A phase plan belongs to the old workflow's repeated step (no phase started: checked above).
  await tx.delete(workItemPhases).where(eq(workItemPhases.workItemId, item.id))
  await tx.delete(phasePlans).where(eq(phasePlans.workItemId, item.id))
  await tx
    .update(workItems)
    .set({ templateId: target.id, currentStepKey: resume.key, sendBack: null, adaptations: { added: [], skipped: [], autoSkipped: [] }, updatedAt: sql`now()` })
    .where(eq(workItems.id, workItemId))
  const carriedList = [...carriedKeys].sort()
  await recordEvent(ctx, {
    type: 'work_item.workflow_switched',
    projectId: item.projectId,
    workItemId,
    taskId: null,
    reason: input.reason,
    payload: { from: current.key, fromName: old.name, to: input.templateKey, toName: target.def.name, toVersion: target.version, step: resume.key, carried: carriedList },
  })
  // Learning (§9): the earlier choice for this item was corrected; the switch is a choice of its own.
  await tx.update(workflowChoices).set({ corrected: true }).where(eq(workflowChoices.workItemId, workItemId))
  await recordChoice(tx, {
    projectId: item.projectId,
    workItemId,
    source: 'switch',
    suggestedKey: current.key,
    chosenKey: input.templateKey,
    chosenBy: 'person',
    chosenById: me.id,
    corrected: true,
    requiredTags: required,
    createdBy: me.id,
  })
  await progressWorkItem(ctx, workItemId)
  return { outcome: 'switched', proposalId: null, carried: carriedList }
}
