import type { Me, MoveWorkItems, MoveWorkItemsResult, WorkflowTemplateDef } from '@yoda/shared'
import { and, asc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import { agentTasks, infraChanges, projectMembers, projects, tasks, workflowTemplates, workItemRepos, workItems } from '../db/schema.js'
import { recordEvent, type WorkCtx } from '../work/context.js'
import { memberRoles } from '../work/engine.js'
import { floorGaps, requiredTags } from '../workflow/policy.js'
import { projectWorkflows } from '../workflow/select.js'
import { lockProject } from './access.js'
import { openStaffUnitOf, requireOpenUnit } from './owner-unit.js'
import { dropTaskDrafts } from '../work/drafts.js'

/**
 * Move work items of the shared space (งานส่วนกลาง) to a real project (1.43.0), all or none. Each item keeps its whole
 * history: its tasks, events, files, knowledge entries, discussions, proposals, agent tasks and threads move with it
 * (AI spend already recorded stays with the shared space, where it was spent). Checked again in the target: the
 * caller may work there, the item's workflow is offered there and keeps the target's floors (a `clinical` project's
 * included), and people who are not its members lose their tasks (back to the PM) and the owner role.
 *
 * "Do not send to AI": items of a no-AI shared space go to an AI-enabled project only by an administrator's move, which
 * is audited; their files, knowledge entries and workflow-learning rows are then marked no-AI themselves, so what was
 * kept from AI stays kept from AI in the target. Flags the rows already carry move with them unchanged.
 */

/** Tables whose rows of a work item carry its project. */
const ITEM_TABLES = [
  'tasks', 'events', 'conversations', 'proposals', 'attachments', 'knowledge_entries', 'discussions', 'agent_tasks',
  'intake_sessions', 'workflow_choices', 'step_suggestions',
] as const

/** Agent task states with a run still to come or under way: the item waits for them to settle before it moves. */
const AGENT_BUSY = ['approval', 'queued', 'running'] as const

const ACTIVE_TASK = ['proposed', 'open', 'in_progress'] as const

const refuse = (reason: string, extra: Record<string, unknown> = {}) => new HttpError(422, { error: 'invalid_state', reason, ...extra })

export interface MoveOptions {
  /** Records an administrator's move from a no-AI shared space to an AI-enabled project (the settings audit log). */
  audit?: (entry: { action: string; newValue: Record<string, unknown> }) => Promise<void>
}

export async function moveWorkItems(
  ctx: WorkCtx,
  me: Me,
  sourceId: string,
  input: MoveWorkItems,
  opts: MoveOptions = {},
): Promise<MoveWorkItemsResult> {
  const { tx } = ctx
  const [source] = await tx
    .select({ id: projects.id, kind: projects.kind, name: projects.name, noAi: projects.noAi })
    .from(projects)
    .where(eq(projects.id, sourceId))
  if (!source) throw notFound()
  if (source.kind !== 'shared') throw refuse('not_shared_space')

  // A new project from the items: administrators only (nobody else creates projects); the caller becomes its PM.
  let targetId = input.projectId ?? null
  if (input.newProject) {
    if (!me.isAdmin) throw forbidden()
    // 1.110.0: the owning unit chosen, else the creator's open staff unit (they become its PM).
    const chosen = input.newProject.ownerUnitId
    if (chosen) await requireOpenUnit(tx, chosen)
    const ownerUnitId = chosen !== undefined ? chosen : await openStaffUnitOf(tx, me.id)
    const [created] = await tx
      .insert(projects)
      .values({ name: input.newProject.name, description: input.newProject.description, createdBy: me.id, ownerUnitId })
      .returning({ id: projects.id })
    targetId = created!.id
    await tx.insert(projectMembers).values({ projectId: targetId, personId: me.id, roles: ['PM'] })
  }
  if (!targetId) throw refuse('no_target')
  if (targetId === sourceId) throw refuse('same_project')

  // Both projects in id order (no deadlock with another move), shared: membership is not changing meanwhile.
  for (const id of [sourceId, targetId].sort()) await lockProject(tx, id, 'share')
  const [target] = await tx
    .select({ id: projects.id, kind: projects.kind, name: projects.name, status: projects.status, noAi: projects.noAi })
    .from(projects)
    .where(eq(projects.id, targetId))
  if (!target) throw notFound()
  if (target.kind === 'shared' || target.status !== 'active') throw refuse('target_not_active')
  // Work kept from AI does not become AI work by moving: only an administrator moves it to an AI-enabled project.
  const liftsNoAi = source.noAi && !target.noAi
  if (liftsNoAi && !me.isAdmin) throw refuse('no_ai_source')
  // The caller may work in the target: an administrator or a member (members may create items there).
  const myTargetRoles = await memberRoles(tx, targetId, me.id)
  if (!me.isAdmin && !myTargetRoles) throw notFound()
  const sourcePm = me.isAdmin || ((await memberRoles(tx, sourceId, me.id))?.includes('PM') ?? false)

  const ids = [...new Set(input.workItemIds)].sort()
  const items = await tx
    .select({
      id: workItems.id,
      projectId: workItems.projectId,
      title: workItems.title,
      description: workItems.description,
      ownerId: workItems.ownerId,
      requestType: workItems.requestType,
      templateKey: workflowTemplates.key,
      definition: workflowTemplates.definition,
    })
    .from(workItems)
    .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
    .where(inArray(workItems.id, ids))
    .orderBy(asc(workItems.id))
    .for('no key update', { of: workItems })
  if (items.length !== ids.length || items.some((w) => w.projectId !== sourceId)) throw notFound()
  // Development phases: a phase item and its work item stay together in one project; neither moves (a phase is
  // planned and finished in its work item's project).
  const phaseLinked = await tx
    .select({ id: workItems.id })
    .from(workItems)
    .where(or(and(inArray(workItems.id, ids), isNotNull(workItems.parentId)), inArray(workItems.parentId, ids)))
    .limit(1)
  if (phaseLinked.length) throw refuse('phase_item')
  // The shared space's coordinator (PM) or an administrator moves any item; anyone else only items they own.
  if (!sourcePm && items.some((w) => w.ownerId !== me.id)) throw forbidden()

  // The target must offer each item's workflow, and the workflow must keep the target's floors (D5).
  const pw = await projectWorkflows(tx, targetId)
  for (const w of items) {
    if (!pw.templates.has(w.templateKey)) throw refuse('workflow_not_offered', { workItemId: w.id, workflow: w.templateKey })
    const required = requiredTags({ type: w.requestType, text: `${w.title}\n${w.description}` }, pw.typeFloors)
    const gaps = floorGaps(w.definition as WorkflowTemplateDef, required, pw.clinical)
    if (gaps.length) throw refuse('policy_floor', { workItemId: w.id, missing: gaps })
  }
  // What belongs to the shared space itself stays: its repositories' links and infrastructure changes, and agent runs
  // under way (they report to the shared space's budget and repositories).
  const [linked] = await tx.select({ id: workItemRepos.workItemId }).from(workItemRepos).where(inArray(workItemRepos.workItemId, ids)).limit(1)
  if (linked) throw refuse('linked_repos', { workItemId: linked.id })
  const [infra] = await tx.select({ id: infraChanges.workItemId }).from(infraChanges).where(inArray(infraChanges.workItemId, ids)).limit(1)
  if (infra) throw refuse('infra_changes', { workItemId: infra.id })
  const [busy] = await tx
    .select({ id: agentTasks.workItemId })
    .from(agentTasks)
    .where(and(inArray(agentTasks.workItemId, ids), inArray(agentTasks.state, [...AGENT_BUSY])))
    .limit(1)
  if (busy) throw refuse('agent_running', { workItemId: busy.id })

  const targetMembers = new Set(
    (await tx.select({ id: projectMembers.personId }).from(projectMembers).where(eq(projectMembers.projectId, targetId))).map((m) => m.id),
  )
  // A new owner where the old one is not a member there: the caller when they are, else the target's first PM.
  const fallbackOwner = targetMembers.has(me.id)
    ? me.id
    : (
        await tx
          .select({ id: projectMembers.personId })
          .from(projectMembers)
          .where(and(eq(projectMembers.projectId, targetId), sql`'PM' = ANY(${projectMembers.roles})`))
          .orderBy(asc(projectMembers.personId))
          .limit(1)
      )[0]?.id ?? null

  const idList = sql`ARRAY[${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)}]`
  for (const table of ITEM_TABLES) {
    await tx.execute(sql`UPDATE ${sql.identifier(table)} SET project_id = ${targetId}::uuid WHERE work_item_id = ANY(${idList})`)
  }

  if (source.noAi) {
    // The source's "do not send to AI" covered these rows; they carry it themselves from now on.
    await tx.execute(sql`UPDATE attachments SET no_ai = true WHERE work_item_id = ANY(${idList})`)
    await tx.execute(sql`UPDATE knowledge_entries SET no_ai = true WHERE work_item_id = ANY(${idList})`)
    await tx.execute(sql`UPDATE workflow_choices SET no_ai = true WHERE work_item_id = ANY(${idList})`)
    await tx.execute(sql`UPDATE step_suggestions SET no_ai = true WHERE work_item_id = ANY(${idList})`)
  }
  if (liftsNoAi) {
    await opts.audit?.({
      action: 'project.move_from_no_ai',
      newValue: { fromProjectId: sourceId, toProjectId: targetId, workItemIds: ids, reason: input.reason || null },
    })
  }

  let unassigned = 0
  for (const w of items) {
    const ownerId = targetMembers.has(w.ownerId) ? w.ownerId : fallbackOwner
    if (!ownerId) throw refuse('no_owner', { workItemId: w.id })
    await tx.update(workItems).set({ projectId: targetId, ownerId }).where(eq(workItems.id, w.id))
    // Staff tasks of people who are not members there go back to the target's PM (the requester keeps theirs).
    const cleared = await tx
      .update(tasks)
      .set({ assigneeId: null, proposedAssigneeId: null, state: 'open', updatedAt: sql`now()` })
      .where(
        and(
          eq(tasks.workItemId, w.id),
          inArray(tasks.state, [...ACTIVE_TASK]),
          sql`${tasks.role} <> 'REQUESTER'`,
          sql`coalesce(${tasks.assigneeId}, ${tasks.proposedAssigneeId}) IS NOT NULL`,
          sql`coalesce(${tasks.assigneeId}, ${tasks.proposedAssigneeId}) NOT IN (SELECT m.person_id FROM project_members m WHERE m.project_id = ${targetId}::uuid)`,
        ),
      )
      .returning({ id: tasks.id })
    await dropTaskDrafts(tx, cleared.map((t) => t.id))
    unassigned += cleared.length
    for (const t of cleared.sort((a, b) => a.id.localeCompare(b.id))) {
      await recordEvent(ctx, { type: 'task.unassigned', projectId: targetId, workItemId: w.id, taskId: t.id, reason: 'moved', payload: {} })
    }
    await recordEvent(ctx, {
      type: 'work_item.moved',
      projectId: targetId,
      workItemId: w.id,
      taskId: null,
      reason: input.reason || null,
      payload: {
        fromProjectId: sourceId,
        fromName: source.name,
        toProjectId: targetId,
        toName: target.name,
        ...(ownerId !== w.ownerId ? { ownerFrom: w.ownerId, ownerTo: ownerId } : {}),
        ...(input.newProject ? { newProject: true } : {}),
        ...(source.noAi ? { noAi: true } : {}),
      },
    })
  }
  return { projectId: targetId, moved: ids, unassigned }
}
