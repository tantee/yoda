import { switchWorkflow } from '../workflow/switch.js'
import { captureDecision } from '../knowledge/capture.js'
import { settleChoice } from '../workflow/select.js'
import { decideAdaptation } from '../workflow/adaptive.js'
import {
  DiscussionCreate,
  Priority,
  Proposal,
  WorkItemCreate,
  WorkItemIntake,
  XpSendCard,
  type Me,
  type ProposalDecision,
  type ProposalKind,
  type ProposalState,
} from '@yoda/shared'
import { and, desc, eq, inArray, isNull, ne, notInArray, or, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { commentRequired, forbidden, HttpError, invalidState, notFound, projectRequired } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { attachments, conversations, discussions, people, projectMembers, projects, proposals, stepSuggestions, workItems } from '../db/schema.js'
import { createDiscussion, decideDiscussion } from '../discussions/service.js'
import { notifyProposalPending } from '../notifications/service.js'
import { lockProject } from '../projects/access.js'
import { sendQuestionCard } from '../relations/questions.js'
import { sendXpRequest } from '../relations/xp.js'
import { openStaffUnitOf } from '../projects/owner-unit.js'
import { recordEvent, type WorkCtx } from '../work/context.js'
import {
  applyStepAdvance,
  createWorkItem,
  isPmOrAdmin,
  lockItem,
  memberRoles,
  stepAdvanceReady,
  type WorkItemRow,
} from '../work/engine.js'

type Conn = Db | Tx
type ProposalRow = typeof proposals.$inferSelect

export type ProposalCreate = {
  projectId: string | null
  workItemId: string | null
  kind: ProposalKind
  summary: string
  reason: string
  payload: Record<string, unknown>
  onBehalfOf: string | null
}


/** Cards only their drafter decides (D8): the chat's send card and question card to another project. */
export const PERSONAL_CARDS: readonly ProposalKind[] = ['xp_request', 'xp_question']

/**
 * Records a pending decision for the project's PMs. `createdByKind` is the context's actor kind. A
 * `create_work_item` proposal takes its project from the payload when not given. Project-less proposals
 * (intake from chat before a project is chosen) record no event: events belong to a project.
 */
export async function createProposal(ctx: WorkCtx, input: ProposalCreate): Promise<string> {
  const payloadProject = typeof input.payload.projectId === 'string' ? input.payload.projectId : null
  const projectId = input.projectId ?? (input.kind === 'create_work_item' ? payloadProject : null)
  const [row] = await ctx.tx
    .insert(proposals)
    .values({
      projectId,
      workItemId: input.workItemId,
      kind: input.kind,
      summary: input.summary,
      reason: input.reason,
      payload: input.payload,
      createdByKind: ctx.actorKind,
      onBehalfOf: input.onBehalfOf,
    })
    .returning({ id: proposals.id })
  const id = row!.id
  // A guard rail's reason travels with the proposal: on its timeline event and in the PMs' notification.
  const guard = typeof input.payload.guard === 'string' ? input.payload.guard : null
  const guardDetail = typeof input.payload.guardDetail === 'string' ? input.payload.guardDetail : null
  if (projectId) {
    await recordEvent(ctx, {
      type: 'proposal.created',
      projectId,
      workItemId: input.workItemId,
      taskId: null,
      payload: {
        proposalId: id,
        kind: input.kind,
        ...(guard ? { guard } : {}),
        ...(guardDetail ? { guardDetail } : {}),
      },
    })
  }
  // A chat's send card (xp_request) is the drafting person's own (D8, review M1): it waits in their chat, and
  // nobody else is told or may send it.
  if (!PERSONAL_CARDS.includes(input.kind)) await notifyProposalPending(ctx, {
    id,
    projectId,
    workItemId: input.workItemId,
    kind: input.kind,
    summary: input.summary,
    reason: guard ? input.reason : '',
    onBehalfOf: input.onBehalfOf,
  })
  return id
}

/** Marks the work item's pending proposals (of `kind`, or all) superseded (caller holds the work item lock). */
export async function supersedePending(ctx: WorkCtx, workItemId: string, kind?: ProposalKind): Promise<void> {
  const rows = await ctx.tx
    .update(proposals)
    .set({ state: 'superseded', decidedAt: sql`now()` })
    .where(
      and(
        eq(proposals.workItemId, workItemId),
        eq(proposals.state, 'pending'),
        kind ? eq(proposals.kind, kind) : undefined,
      ),
    )
    .returning()
  rows.sort((a, b) => a.id.localeCompare(b.id))
  for (const p of rows) await recordDecision(ctx, p, 'proposal.superseded')
  const adapted = rows.filter((p) => p.kind === 'adapt_steps').map((p) => p.id)
  if (adapted.length) {
    await ctx.tx.update(stepSuggestions).set({ outcome: 'superseded' }).where(and(inArray(stepSuggestions.proposalId, adapted), eq(stepSuggestions.outcome, 'proposed')))
  }
}

async function recordDecision(
  ctx: WorkCtx,
  p: Pick<ProposalRow, 'id' | 'projectId' | 'workItemId' | 'kind'>,
  type: 'proposal.accepted' | 'proposal.rejected' | 'proposal.superseded',
): Promise<void> {
  if (!p.projectId) return
  await recordEvent(ctx, {
    type,
    projectId: p.projectId,
    workItemId: p.workItemId,
    taskId: null,
    payload: { proposalId: p.id, kind: p.kind },
  })
}

async function isPmAnywhere(tx: Conn, personId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: projectMembers.projectId })
    .from(projectMembers)
    .where(and(eq(projectMembers.personId, personId), sql`'PM' = any(${projectMembers.roles})`))
    .limit(1)
  return !!row
}

/**
 * Deciders: admins; PMs of the proposal's project (for a project-less proposal, of the chosen `target`
 * project); and for `create_work_item`, the person it was made on behalf of. Others get 403 when they could
 * see the proposal (project members; for project-less ones, PMs of any project), 404 otherwise.
 */
async function requireCanDecide(tx: Tx, me: Me, p: ProposalRow, target: string | null, decision?: 'accept' | 'reject'): Promise<void> {
  // A send card to another project (1.109.0) is personal: only the person whose chat drafted it sends it. An
  // administrator may only reject one (a stale draft), and never sends a request as someone else.
  if (PERSONAL_CARDS.includes(p.kind as ProposalKind)) {
    if (p.onBehalfOf === me.id) return
    if (me.isAdmin && decision === 'reject') return
    if (me.isAdmin || (p.projectId && (await memberRoles(tx, p.projectId, me.id)) !== null)) throw forbidden()
    throw notFound()
  }
  // A new project asked for in the chat: only an administrator decides (creating a project is admin-only,
  // POST /projects), and never the person who asked, checked first so being an admin does not bypass it.
  if (p.kind === 'create_project') {
    if (p.onBehalfOf === me.id) throw forbidden()
    if (me.isAdmin) return
    throw notFound()
  }
  if (me.isAdmin) return
  if ((p.kind === 'create_work_item' || p.kind === 'raise_discussion') && p.onBehalfOf === me.id) return
  if (target && (await isPmOrAdmin(tx, me, target))) return
  const sees = p.projectId ? (await memberRoles(tx, p.projectId, me.id)) !== null : await isPmAnywhere(tx, me.id)
  if (!sees) throw notFound()
  // A PM deciding a project-less proposal decides as PM of the project they choose.
  throw !p.projectId && !target ? projectRequired() : forbidden()
}

async function setState(
  ctx: WorkCtx,
  p: ProposalRow,
  state: ProposalState,
  me: Me | null,
  note: string | null,
  extra: { projectId?: string; workItemId?: string; payload?: Record<string, unknown> } = {},
): Promise<void> {
  await ctx.tx
    .update(proposals)
    .set({ state, decidedBy: me?.id ?? null, decisionNote: note, decidedAt: sql`now()`, ...extra })
    .where(eq(proposals.id, p.id))
  const type = state === 'accepted' ? 'proposal.accepted' : state === 'rejected' ? 'proposal.rejected' : 'proposal.superseded'
  await recordDecision(ctx, { ...p, ...extra }, type)
}

/**
 * A person as `Me` (staff from the override or the last seen token), e.g. whom a proposal was made for. Null for a
 * person whose account is turned off in Admin → People (1.105.0 re-review R1): nothing acts as them, from chat, a
 * proposal, a run they started or the coordinator.
 */
export async function personAsMe(tx: Conn, id: string): Promise<Me | null> {
  const [row] = await tx.select().from(people).where(eq(people.id, id))
  if (!row || row.accountDisabledAt) return null
  return {
    id: row.id,
    username: row.username,
    displayName: row.displayName,
    email: row.email,
    isStaff: row.isAdmin || (row.staffOverride ?? row.lastSeenStaff),
    isAdmin: row.isAdmin,
  }
}

export type DecideResult = { superseded: boolean }

/**
 * Accepts or rejects a pending proposal. Locks (in order) the target project in share mode for
 * `create_work_item`, the work item when there is one, then the proposal row; a non-pending proposal → 409.
 * When an accepted proposal no longer applies (work item cancelled / done, step already advanced), it is
 * marked `superseded` and `{ superseded: true }` is returned: the caller commits, then answers 409.
 */
export async function decideProposal(ctx: WorkCtx, me: Me, id: string, decision: ProposalDecision): Promise<DecideResult> {
  const result = await decideProposalInner(ctx, me, id, decision)
  // Knowledge capture (1.48): a PM's decision on a work item, with the reason they gave, becomes a ข้อตัดสินใจ draft.
  const note = decision.note?.trim()
  if (!result.superseded && note) {
    const [p] = await ctx.tx.select().from(proposals).where(eq(proposals.id, id))
    if (p?.workItemId && p.projectId) {
      await captureDecision(ctx, {
        projectId: p.projectId,
        workItemId: p.workItemId,
        sourceRef: `proposal:${p.id}`,
        what: `PM decision on a ${p.kind.replace(/_/g, ' ')} proposal: ${decision.decision === 'accept' ? 'accepted' : 'rejected'}`,
        text: note,
        actorId: me.id,
      })
    }
  }
  return result
}

async function decideProposalInner(ctx: WorkCtx, me: Me, id: string, decision: ProposalDecision): Promise<DecideResult> {
  const { tx } = ctx
  // project_id / work_item_id only change on accepting a create_work_item proposal, which the row lock
  // below serialises (a concurrent decider then finds it no longer pending).
  const [ref] = await tx.select().from(proposals).where(eq(proposals.id, id))
  if (!ref) throw notFound()
  const target = ref.kind === 'create_work_item' ? (ref.projectId ?? decision.projectId ?? null) : ref.projectId
  // Cheap check before taking any lock (re-checked under the locks below): non-deciders never wait on rows.
  await requireCanDecide(tx, me, ref, target, decision.decision)
  // A proposal's project is fixed; choosing another one is a client error, not silently ignored.
  if (ref.projectId && decision.projectId && decision.projectId !== ref.projectId) {
    throw new HttpError(422, { error: 'invalid_state' })
  }
  if (ref.kind === 'create_work_item' && target && decision.decision === 'accept') await lockProject(tx, target, 'share')
  const item: WorkItemRow | null = ref.workItemId ? await lockItem(tx, ref.workItemId) : null
  const [p] = await tx.select().from(proposals).where(eq(proposals.id, id)).for('update')
  if (!p) throw notFound()
  await requireCanDecide(tx, me, p, target, decision.decision)
  if (p.state !== 'pending') throw invalidState()
  const note = decision.note?.trim() ? decision.note.trim() : null

  if (decision.decision === 'reject') {
    // The item stays on its finished step; the PM says why, and may advance it later (advanceWorkItem).
    if (p.kind === 'step_advance' && !note) throw commentRequired()
    await setState(ctx, p, 'rejected', me, note)
    // A rejected step suggestion is recorded for the reports and the project's examples (D13).
    if (p.kind === 'adapt_steps') await decideAdaptation(ctx, p, 'reject', me.id)
    return { superseded: false }
  }

  const payload = (p.payload ?? {}) as Record<string, unknown>
  switch (p.kind) {
    case 'step_advance': {
      if (!item) throw invalidState()
      const status =
        typeof payload.toStep === 'string' ? await stepAdvanceReady(tx, item, payload.fromStep, payload.toStep) : null
      if (!status) {
        await setState(ctx, p, 'superseded', null, null)
        return { superseded: true }
      }
      // Accepted before advancing, so the following step's proposal can be created meanwhile.
      await setState(ctx, p, 'accepted', me, note)
      await applyStepAdvance(ctx, item, status)
      return { superseded: false }
    }
    case 'priority_change': {
      const to = Priority.safeParse(payload.priority)
      if (!item || !to.success) throw invalidState()
      if (item.state !== 'active') {
        await setState(ctx, p, 'superseded', null, null)
        return { superseded: true }
      }
      await tx.update(workItems).set({ priority: to.data, updatedAt: sql`now()` }).where(eq(workItems.id, item.id))
      await recordEvent(ctx, {
        type: 'work_item.priority_changed',
        projectId: item.projectId,
        workItemId: item.id,
        taskId: null,
        payload: { from: item.priority, to: to.data, proposalId: p.id },
      })
      await setState(ctx, p, 'accepted', me, note)
      return { superseded: false }
    }
    case 'create_work_item': {
      if (!target) throw projectRequired()
      const requested = typeof payload.requesterId === 'string' ? payload.requesterId : undefined
      // Created as the person it was proposed for when they may create work items there; otherwise (e.g. a
      // requester's intake) by the deciding PM, with that person as the requester.
      const behalf = p.onBehalfOf ? await personAsMe(tx, p.onBehalfOf) : null
      const behalfCanCreate = !!behalf && (behalf.isAdmin || (await memberRoles(tx, target, behalf.id)) !== null)
      const creator = behalfCanCreate ? behalf! : me
      const input = WorkItemCreate.parse({
        title: payload.title,
        description: payload.description ?? '',
        templateKey: payload.templateKey,
        priority: payload.priority ?? 'normal',
        requesterId: requested ?? (behalf && !behalfCanCreate ? behalf.id : undefined),
      })
      // A request confirmed in the chat intake: its summary pre-fills the intake step (the PM decides it).
      const intake = WorkItemIntake.safeParse(payload.intake)
      const requestType = typeof payload.requestType === 'string' ? payload.requestType : null
      const workItemId = await createWorkItem(ctx, creator, target, input, {
        ...(intake.success ? { intake: { ...intake.data, completeByAi: false } } : {}),
        floor: { type: requestType },
        requestSource: typeof payload.agentTaskId === 'string' ? 'agent' : 'chat',
      })
      if (p.onBehalfOf) await linkIntakeUploads(tx, p.onBehalfOf, payload.attachmentIds, target, workItemId)
      // The workflow choice it carried (intake, or the secretary's proposal) is settled by the deciding PM.
      if (typeof payload.choiceId === 'string') await settleChoice(tx, payload.choiceId, { projectId: target, workItemId, chosenKey: input.templateKey, by: me.id })
      await setState(ctx, p, 'accepted', me, note, { projectId: target, workItemId })
      return { superseded: false }
    }
    case 'raise_discussion': {
      if (!p.projectId) throw invalidState()
      if (item && item.state !== 'active') throw invalidState()
      const input = DiscussionCreate.safeParse({
        ...payload,
        projectId: p.projectId,
        workItemId: p.workItemId ?? undefined,
        taskId: undefined,
        requestBrief: true,
      })
      if (!input.success) throw invalidState()
      // Raised as the person it was proposed for when they may raise it there; otherwise by the deciding PM.
      const behalf = p.onBehalfOf ? await personAsMe(tx, p.onBehalfOf) : null
      const behalfCanRaise = !!behalf && behalf.isStaff && (behalf.isAdmin || (await memberRoles(tx, p.projectId, behalf.id)) !== null)
      const discussionId = await createDiscussion(ctx, behalfCanRaise ? behalf! : me, input.data)
      await setState(ctx, p, 'accepted', me, note, { payload: { ...payload, discussionId } })
      return { superseded: false }
    }
    case 'create_project': {
      const name = typeof payload.name === 'string' ? payload.name.trim() : ''
      const description = typeof payload.description === 'string' ? payload.description : ''
      if (!name) throw invalidState()
      // The person who accepts becomes its first PM; the one who asked hears of it (decision notification).
      // 1.108.0: owned by the accepting PM's open staff unit (none without one); they can change it later.
      const ownerUnitId = await openStaffUnitOf(tx, me.id)
      const [row] = await tx.insert(projects).values({ name: name.slice(0, 200), description: description.slice(0, 5000), createdBy: me.id, ownerUnitId }).returning({ id: projects.id })
      await tx.insert(projectMembers).values({ projectId: row!.id, personId: me.id, roles: ['PM'] })
      await setState(ctx, p, 'accepted', me, note, { projectId: row!.id, payload: { ...payload, projectId: row!.id } })
      return { superseded: false }
    }
    case 'switch_workflow': {
      // Someone asked to move the item to another workflow (D9): the deciding PM switches it, under the same rules.
      if (!item) throw invalidState()
      const templateKey = typeof payload.templateKey === 'string' ? payload.templateKey : null
      const reason = typeof payload.reason === 'string' && payload.reason.trim() ? payload.reason : (note ?? '-')
      if (!templateKey || item.state !== 'active') {
        await setState(ctx, p, 'superseded', null, null)
        return { superseded: true }
      }
      await setState(ctx, p, 'accepted', me, note)
      await switchWorkflow(ctx, me, item.id, { templateKey, reason })
      return { superseded: false }
    }
    case 'adapt_steps': {
      // The AI suggested skipping an optional step ahead (§8.2): skipped as the item reaches it, unless it moved on.
      const outcome = await decideAdaptation(ctx, p, 'accept', me.id)
      if (outcome === 'superseded') {
        await setState(ctx, p, 'superseded', null, null)
        return { superseded: true }
      }
      await setState(ctx, p, 'accepted', me, note)
      return { superseded: false }
    }
    case 'xp_request': {
      // The chat's send card (1.109.0, D8): ส่งคำขอ sends it as the person pressing it (their own rights apply).
      if (!p.projectId) throw invalidState()
      const card = XpSendCard.parse(payload)
      const { toProjectId, toProjectName: _n, blocksTitle: _b, phaseTitle: _p, ...send } = card
      const sent = await sendXpRequest(ctx, me, toProjectId, { ...send, fromProjectId: p.projectId })
      await setState(ctx, p, 'accepted', me, note, { payload: { ...payload, ...sent } })
      return { superseded: false }
    }
    case 'xp_question': {
      // The chat's question card (1.112.0, D8): ส่งคำถาม asks the other project as the person pressing it.
      const sent = await sendQuestionCard(ctx, me, p)
      await setState(ctx, p, 'accepted', me, note, { payload: { ...payload, ...sent } })
      return { superseded: false }
    }
    case 'record_decision': {
      // A decision meeting minutes found (D14): recorded on its discussion by the deciding PM, as they would by hand.
      const discussionId = typeof payload.discussionId === 'string' ? payload.discussionId : null
      const text = typeof payload.decision === 'string' ? payload.decision.trim() : ''
      if (!discussionId || !text) throw invalidState()
      const [d] = await tx.select({ state: discussions.state }).from(discussions).where(eq(discussions.id, discussionId))
      if (!d || (d.state !== 'open' && d.state !== 'scheduled')) {
        await setState(ctx, p, 'superseded', null, null)
        return { superseded: true }
      }
      await decideDiscussion(ctx, me, discussionId, { decision: text })
      await setState(ctx, p, 'accepted', me, note)
      return { superseded: false }
    }
  }
  throw invalidState()
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Files attached to a `create_work_item` proposal (`submit_request`) join the new work item, under the same
 * rule as a requester's own chat files on a task submit: uploaded by `personId` to a conversation they own and
 * not yet in any project. Ids that no longer qualify (deleted, already linked elsewhere) are skipped.
 */
export async function linkIntakeUploads(tx: Tx, personId: string, raw: unknown, projectId: string, workItemId: string): Promise<void> {
  const ids = Array.isArray(raw) ? [...new Set(raw.filter((x): x is string => typeof x === 'string' && UUID.test(x)))] : []
  if (!ids.length) return
  await tx
    .update(attachments)
    .set({ projectId, workItemId })
    .where(
      and(
        inArray(attachments.id, ids),
        isNull(attachments.projectId),
        isNull(attachments.workItemId),
        isNull(attachments.taskId),
        eq(attachments.uploadedBy, personId),
        inArray(
          attachments.conversationId,
          tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.ownerId, personId)),
        ),
      ),
    )
}

function toProposal(row: ProposalRow, decidedByName: string | null, requesterName: string | null): Proposal {
  return Proposal.parse({
    id: row.id,
    projectId: row.projectId,
    workItemId: row.workItemId,
    kind: row.kind,
    summary: row.summary,
    reason: row.reason,
    payload: row.payload ?? {},
    state: row.state,
    createdByKind: row.createdByKind,
    onBehalfOfId: row.onBehalfOf,
    decidedById: row.decidedBy,
    decidedByName,
    requesterName,
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
  })
}

async function select(db: Conn, where: SQL | undefined): Promise<Proposal[]> {
  const requester = alias(people, 'requester')
  const rows = await db
    .select({ p: proposals, name: people.displayName, requesterName: requester.displayName })
    .from(proposals)
    .leftJoin(people, eq(people.id, proposals.decidedBy))
    // The named requester, else (a requester's own intake from chat) the person it was proposed for.
    .leftJoin(
      requester,
      sql`${requester.id}::text = coalesce(${proposals.payload}->>'requesterId', case when ${proposals.kind} = 'create_work_item' then ${proposals.onBehalfOf}::text end)`,
    )
    .where(where)
    .orderBy(desc(proposals.createdAt), desc(proposals.id))
  return rows.map((r) => toProposal(r.p, r.name ?? null, r.requesterName ?? null))
}

export async function getProposal(db: Conn, id: string): Promise<Proposal> {
  const [p] = await select(db, eq(proposals.id, id))
  if (!p) throw notFound()
  return p
}

const memberProjects = (me: Me) =>
  sql`select ${projectMembers.projectId} from ${projectMembers} where ${projectMembers.personId} = ${me.id}`

/**
 * Staff: proposals of a project they can see (member or admin; 404 otherwise), or without `projectId`, of
 * all their projects plus project-less ones they may decide (admins, PMs) or that were made on their behalf.
 */
export async function listProposals(
  db: Conn,
  me: Me,
  filter: { projectId?: string; state?: ProposalState },
): Promise<Proposal[]> {
  if (!me.isStaff) throw forbidden()
  const state = filter.state ? eq(proposals.state, filter.state) : undefined
  if (filter.projectId) {
    const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, filter.projectId))
    if (!project) throw notFound()
    if (!me.isAdmin && (await memberRoles(db, filter.projectId, me.id)) === null) throw notFound()
    return select(db, and(eq(proposals.projectId, filter.projectId), state, personalOnly(me)))
  }
  const scope = me.isAdmin
    ? undefined
    : or(
        sql`${proposals.projectId} in (${memberProjects(me)})`,
        // New-project proposals are decided by administrators only; a PM sees those they asked for.
        (await isPmAnywhere(db, me.id))
          ? and(isNull(proposals.projectId), or(ne(proposals.kind, 'create_project'), eq(proposals.onBehalfOf, me.id)))
          : and(isNull(proposals.projectId), eq(proposals.onBehalfOf, me.id)),
      )
  return select(db, and(scope, state, personalOnly(me)))
}

/** Send and question cards (xp_request, xp_question) are seen by the person whose chat drafted them, and by administrators. */
function personalOnly(me: Me) {
  return me.isAdmin ? undefined : or(notInArray(proposals.kind, [...PERSONAL_CARDS]), eq(proposals.onBehalfOf, me.id))
}

/**
 * Pending proposals `me` can decide, for /me/todo. Project proposals follow the confirmations scope (the
 * projects where `me` is PM; admins also PM-less projects); plus `create_work_item` ones made on their
 * behalf, and project-less ones for admins and PMs. Proposals of work items no longer active are left out.
 */
export async function pendingForDecider(db: Conn, me: Me): Promise<Proposal[]> {
  const pmProjects = sql`select pm.project_id from ${projectMembers} pm where pm.person_id = ${me.id} and 'PM' = any(pm.roles)`
  const pmless = sql`select p.id from ${projects} p where not exists (select 1 from ${projectMembers} pm where pm.project_id = p.id and 'PM' = any(pm.roles))`
  const projectScope = me.isAdmin
    ? sql`(${proposals.projectId} in (${pmProjects}) or ${proposals.projectId} in (${pmless}))`
    : sql`${proposals.projectId} in (${pmProjects})`
  const decideProjectless = me.isAdmin || (await isPmAnywhere(db, me.id))
  const rows = await select(
    db,
    and(
      eq(proposals.state, 'pending'),
      or(
        // A send card is never a PM's to decide (review M1): only its drafter's.
        and(projectScope, notInArray(proposals.kind, [...PERSONAL_CARDS])),
        and(inArray(proposals.kind, ['create_work_item', 'raise_discussion', ...PERSONAL_CARDS]), eq(proposals.onBehalfOf, me.id)),
        decideProjectless
          ? and(
              isNull(proposals.projectId),
              // New-project proposals: administrators only, and never the one who asked.
              me.isAdmin
                ? or(ne(proposals.kind, 'create_project'), sql`${proposals.onBehalfOf} is distinct from ${me.id}`)
                : ne(proposals.kind, 'create_project'),
            )
          : undefined,
      ),
      or(
        isNull(proposals.workItemId),
        inArray(
          proposals.workItemId,
          db.select({ id: workItems.id }).from(workItems).where(eq(workItems.state, 'active')),
        ),
      ),
    ),
  )
  return rows.reverse()
}

/** The form sent what the chat's send card drafted (แก้ไข then ส่ง, 1.109.0): the card is settled as accepted. */
export async function acceptXpSendCard(ctx: WorkCtx, me: Me, proposalId: string, fromProjectId: string, sent: Record<string, unknown>): Promise<void> {
  const [p] = await ctx.tx.select().from(proposals).where(eq(proposals.id, proposalId)).for('update')
  // Only the drafter's own card is settled by their form send (review M1).
  if (!p || p.kind !== 'xp_request' || p.projectId !== fromProjectId || p.onBehalfOf !== me.id) throw notFound()
  if (p.state !== 'pending') throw invalidState()
  await setState(ctx, p, 'accepted', me, null, { payload: { ...((p.payload ?? {}) as Record<string, unknown>), ...sent } })
}
