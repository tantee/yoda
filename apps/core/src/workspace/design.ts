import {
  applyOps,
  diffModels,
  emptyModel,
  findElement,
  impactOps,
  kindOfId,
  kindsFor,
  RequirementsData,
  rebaseDesign,
  seedDesign,
  seedModel,
  shown,
  WorkspaceModel,
  type DesignInfo,
  type Me,
  type TaskResult,
  type WorkflowTemplateDef,
  type WorkspacePin,
  redactSecretsInProse,
} from '@yoda/shared'
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { events, people, tasks, workItems, workspaceMessages, workspacePins, workspaces, workspaceVersions } from '../db/schema.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { definitionOf, isPmOrLead, lockItem, sendBackWorkItem, taskDefinition } from '../work/engine.js'
import { projectLanguages } from '../ai/language.js'
import { aiBlocked, canAgreeWorkspace, canEditWorkspace, lockWorkspace, putVersion, requireOpenWorkspace, TURN_STALE_MS, turnBusy, versionOf, visibleWorkspace, workspaceClosed, type WorkspaceDeps, type WorkspaceRow } from './service.js'
import { boundWorkspaces, workspaceKindOf } from './enabled.js'

/**
 * The design workspace (1.92.0, docs/design/requirements-workspace.md §3.2, phase 3): seeded from the agreed
 * requirement version and the exploration report, moved onto a newer agreed requirement (rebase), DEV review pins,
 * and a requirement gap sent back to the BA with the element (§11: permission checks here, events for the audit).
 */

type Conn = Db | Tx

/** Characters of the exploration report kept for the design's prompts. */
export const REPORT_CHARS = 12_000
/** Open pins a workspace may hold (each is a version's comment; resolve some first). */
export const PINS_MAX = 200

// ---------------------------------------------------------------------------------------------------------------
// What a design is based on

/** The requirements workspace of the item, when there is one. */
export async function requirementsWorkspaceOf(db: Conn, workItemId: string): Promise<WorkspaceRow | null> {
  const [row] = await db.select().from(workspaces).where(and(eq(workspaces.workItemId, workItemId), eq(workspaces.kind, 'requirements')))
  return row ?? null
}

/**
 * The requirement a design starts from (§3.2): the newest agreed version of the item's requirements workspace; without
 * one (a template with no requirements workspace), the newest accepted requirements form, as phase 1 seeds it.
 */
export async function requirementSource(db: Conn, workItemId: string): Promise<{ model: WorkspaceModel; basedOn: { workspaceId: string | null; n: number } }> {
  const rws = await requirementsWorkspaceOf(db, workItemId)
  if (rws?.agreedN) {
    const v = await versionOf(db, rws.id, rws.agreedN)
    return { model: WorkspaceModel.parse(v.model), basedOn: { workspaceId: rws.id, n: rws.agreedN } }
  }
  const rows = await db
    .select({ result: tasks.result })
    .from(tasks)
    .where(and(eq(tasks.workItemId, workItemId), eq(tasks.state, 'accepted'), isNull(tasks.supersededAt)))
    .orderBy(desc(tasks.updatedAt))
  for (const r of rows) {
    const parsed = RequirementsData.safeParse((r.result as TaskResult | null)?.data)
    if (parsed.success) return { model: seedModel({ requirements: parsed.data }), basedOn: { workspaceId: null, n: 0 } }
  }
  return { model: emptyModel(), basedOn: { workspaceId: null, n: 0 } }
}

/**
 * The exploration report of the item's step (§3.2 step 1): the newest accepted result of a runner task with the
 * `explore` preset in the same step as `stepKey`, cut to `REPORT_CHARS`. Empty when there is none.
 */
export async function explorationReport(db: Conn, item: { id: string; templateId: string; adaptations: unknown }, def: WorkflowTemplateDef | null, stepKey: string): Promise<string> {
  const keys = (def?.steps.find((s) => s.key === stepKey)?.tasks ?? []).filter((t) => t.capability === 'agent' && t.agent?.preset === 'explore').map((t) => t.key)
  if (!keys.length) return ''
  const [t] = await db
    .select({ result: tasks.result })
    .from(tasks)
    .where(and(eq(tasks.workItemId, item.id), inArray(tasks.templateTaskKey, keys), eq(tasks.state, 'accepted'), isNull(tasks.supersededAt)))
    .orderBy(desc(tasks.updatedAt))
    .limit(1)
  return ((t?.result as TaskResult | null)?.text ?? '').slice(0, REPORT_CHARS)
}

/**
 * Creates the item's design workspace on `task` (the caller holds the work item lock): version 1 is the agreed
 * requirement with no design yet, plus the files the exploration report names as the impact list (code, no AI).
 */
export async function createDesignWorkspace(ctx: WorkCtx, config: WorkDeps['config'], item: typeof workItems.$inferSelect, task: { id: string; stepKey: string; templateId: string | null }, createdBy: string | null): Promise<string> {
  const { tx } = ctx
  const src = await requirementSource(tx, item.id)
  let model = seedDesign(src.model, src.basedOn)
  const report = await explorationReport(tx, item, await taskDefinition(tx, task, item), task.stepKey)
  if (report) model = applyOps(model, impactOps(report, model), 'person', kindsFor('design')).model
  const [ws] = await tx.insert(workspaces).values({ projectId: item.projectId, workItemId: item.id, kind: 'design', taskId: task.id, headN: 1, createdBy }).returning()
  const lang = (await projectLanguages(tx, config, item.projectId)).team
  await tx.insert(workspaceVersions).values({
    workspaceId: ws!.id,
    n: 1,
    model,
    summary:
      lang === 'th'
        ? `ฉบับแรก: จากข้อกำหนด${src.basedOn.n ? `ฉบับ ${src.basedOn.n}` : ''}ที่ยืนยันแล้วและรายงานสำรวจระบบเดิม`
        : `Version 1: from the agreed requirements${src.basedOn.n ? ` version ${src.basedOn.n}` : ''} and the exploration report`,
    source: 'seed',
    authorKind: 'system',
    added: diffModels(emptyModel(), model).length,
  })
  await recordEvent(ctx, { type: 'workspace.opened', projectId: item.projectId, workItemId: item.id, taskId: task.id, payload: { workspaceId: ws!.id, taskId: task.id, kind: 'design' } })
  return ws!.id
}

/**
 * Moves a design onto the newest agreed requirement version when it is newer than the one it was based on (the
 * workspace row locked by the caller). Returns the new version number, or null when there is nothing newer.
 */
export async function rebaseLocked(ctx: WorkCtx, config: WorkDeps['config'], ws: WorkspaceRow, actor: { kind: 'person' | 'system'; id: string | null }): Promise<number | null> {
  const head = WorkspaceModel.parse((await versionOf(ctx.tx, ws.id, ws.headN)).model)
  const rws = await requirementsWorkspaceOf(ctx.tx, ws.workItemId)
  if (!rws?.agreedN || (head.basedOn?.workspaceId === rws.id && head.basedOn.n >= rws.agreedN)) return null
  const req = WorkspaceModel.parse((await versionOf(ctx.tx, rws.id, rws.agreedN)).model)
  const from = head.basedOn?.n ?? 0
  const model = rebaseDesign(head, req, { workspaceId: rws.id, n: rws.agreedN })
  const lang = (await projectLanguages(ctx.tx, config, ws.projectId)).team
  const summary = lang === 'th' ? `ปรับตามข้อกำหนดฉบับ ${rws.agreedN} ที่ยืนยันแล้ว` : `Moved onto the agreed requirements version ${rws.agreedN}`
  const n = await putVersion(ctx, ws, { model, ops: [], source: 'rebase', authorKind: actor.kind, authorId: actor.id, summary }, lang)
  if (n !== null) await recordEvent(ctx, { type: 'workspace.rebased', projectId: ws.projectId, workItemId: ws.workItemId, taskId: ws.taskId, actorKind: actor.kind, payload: { workspaceId: ws.id, from, to: rws.agreedN, n } })
  return n
}

/** `POST /workspaces/:id/rebase`: an editor moves the design onto the newest agreed requirement version. */
export async function rebaseWorkspace(deps: WorkDeps, me: Me, id: string): Promise<{ n: number | null }> {
  const ws0 = await visibleWorkspace(deps.db, me, id)
  if (ws0.kind !== 'design') throw invalidState('not_design')
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const ws = await lockWorkspace(ctx.tx, id)
    await requireOpenWorkspace(ctx.tx, ws)
    if (!(await canAgreeWorkspace(ctx.tx, me, ws))) throw forbidden()
    const n = await rebaseLocked(ctx, deps.config, ws, { kind: 'person', id: me.id })
    if (n === null) throw invalidState('nothing_newer')
    return { n }
  })
}

// ---------------------------------------------------------------------------------------------------------------
// The automatic first AI draft (1.117.8)

/** Has anyone designed in this model? The impact list the exploration report seeds (version 1) does not count. */
export function hasDesignElements(m: WorkspaceModel): boolean {
  return m.components.length + m.sequences.length + m.tables.length + m.apis.length + m.decisions.length + m.risks.length > 0
}

/** A design's versions that are only the seed (or its rebase onto a newer agreed requirement): no one has designed yet. */
const seedLikeDesignVersions = (versions: readonly { source: string }[]): boolean =>
  versions.length > 0 && versions.every((v) => v.source === 'seed' || v.source === 'rebase')

const draftEventFor = (tx: Conn, workspaceId: string) =>
  tx
    .select({ id: events.id, type: events.type, createdAt: events.createdAt })
    .from(events)
    .where(and(inArray(events.type, ['workspace.draft_started', 'workspace.drafted']), sql`${events.payload}->>'workspaceId' = ${workspaceId}`))

/**
 * Queues the first AI draft of a newly opened design workspace when the workspace is still only its seed and no one has
 * worked it yet (1.117.8, docs/design/requirements-workspace.md §3.2): one per workspace, whether it was just created
 * or seeded earlier, with the AI allowed on the project and item (a no-AI, restricted or archived item or one without
 * an AI model queues nothing). Records `workspace.draft_started` so the page shows drafting at once; the job
 * (`design-draft`) does the same checks under the workspace's turn slot. Returns whether it queued the job.
 */
export async function queueDesignDraft(ctx: WorkCtx, deps: Pick<WorkspaceDeps, 'ai'>, ws: WorkspaceRow, taskId: string | null): Promise<boolean> {
  if (ws.kind !== 'design' || turnBusy(ws)) return false
  const { tx } = ctx
  if (await workspaceClosed(tx, ws)) return false
  if (await aiBlocked(tx, ws, deps.ai)) return false
  const versions = await tx.select({ n: workspaceVersions.n, source: workspaceVersions.source, model: workspaceVersions.model }).from(workspaceVersions).where(eq(workspaceVersions.workspaceId, ws.id))
  if (!seedLikeDesignVersions(versions)) return false
  const head = versions.find((v) => v.n === ws.headN)
  if (!head || hasDesignElements(WorkspaceModel.parse(head.model))) return false
  // A person already talking in the workspace is working it: the automatic draft does not step in.
  const [talked] = await tx
    .select({ id: workspaceMessages.id })
    .from(workspaceMessages)
    .where(and(eq(workspaceMessages.workspaceId, ws.id), eq(workspaceMessages.authorKind, 'person'), eq(workspaceMessages.purpose, 'chat')))
    .limit(1)
  if (talked) return false
  // Once scheduled (or drafted), opening it again never starts another.
  const [already] = await draftEventFor(tx, ws.id).limit(1)
  if (already) return false
  await recordEvent(ctx, { type: 'workspace.draft_started', projectId: ws.projectId, workItemId: ws.workItemId, taskId: taskId ?? ws.taskId, payload: { workspaceId: ws.id, kind: 'design' } })
  ctx.jobs.push({ name: 'design-draft', id: ws.id })
  return true
}

/**
 * Is the design's automatic first draft queued or running (the page shows it drafting, and a seeded or rebased-only
 * workspace with AI allowed is what it drafts)? A marker left by a job that never ran does not keep saying drafting.
 */
export async function designDrafting(db: Conn, ws: WorkspaceRow, head: WorkspaceModel, versions: readonly { source: string }[], busy: boolean): Promise<boolean> {
  if (hasDesignElements(head) || !seedLikeDesignVersions(versions)) return false
  if (await workspaceClosed(db, ws)) return false
  if (busy) return true
  const [last] = await draftEventFor(db, ws.id).orderBy(desc(events.seq)).limit(1)
  if (last?.type !== 'workspace.draft_started' || Date.now() - last.createdAt.getTime() >= TURN_STALE_MS) return false
  const [talked] = await db
    .select({ id: workspaceMessages.id })
    .from(workspaceMessages)
    .where(and(eq(workspaceMessages.workspaceId, ws.id), eq(workspaceMessages.authorKind, 'person'), eq(workspaceMessages.purpose, 'chat')))
    .limit(1)
  return !talked
}

// ---------------------------------------------------------------------------------------------------------------
// Pins (DEV review, §3.2 step 5) and the send-back to the BA (§3.2 step 4)

/** The viewer's open review or approval task of the item whose template opens this kind of workspace. */
async function reviewTaskOf(db: Conn, me: Me, ws: WorkspaceRow): Promise<string | null> {
  const rows = await db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.workItemId, ws.workItemId),
        eq(tasks.assigneeId, me.id),
        inArray(tasks.state, ['open', 'in_progress']),
        inArray(tasks.type, ['review', 'approval']),
        isNull(tasks.supersededAt),
      ),
    )
  if (!rows.length) return null
  const [item] = await db.select().from(workItems).where(eq(workItems.id, ws.workItemId))
  if (!item) return null
  // 1.95.1: a design turned on for an item on an older version opens from its step's review and approval too.
  const bound = (await boundWorkspaces(db, [item.id])).get(item.id) ?? []
  for (const t of rows) {
    const def = await taskDefinition(db, t, item)
    if (workspaceKindOf(def, t.stepKey, t.templateTaskKey, bound) === ws.kind && t.role !== 'REQUESTER') return t.id
  }
  return null
}

/** May `me` pin a comment on this workspace: an editor, or the reviewer of its open review or approval (§11). */
export async function canPin(db: Conn, me: Me, ws: WorkspaceRow): Promise<{ ok: boolean; taskId: string | null }> {
  if (!me.isStaff) return { ok: false, taskId: null }
  // An archived project's design is read-only (1.90.3), and a finished or cancelled item's (1.116.2): the reviewer's
  // branch does not go through canEditWorkspace.
  if (await workspaceClosed(db, ws)) return { ok: false, taskId: null }
  const taskId = await reviewTaskOf(db, me, ws)
  if (taskId) return { ok: true, taskId }
  return { ok: await canEditWorkspace(db, me, ws), taskId: null }
}

/** The open pins of a workspace, newest first. */
export async function openPins(db: Conn, workspaceId: string): Promise<WorkspacePin[]> {
  const rows = await db
    .select({ p: workspacePins, name: people.displayName })
    .from(workspacePins)
    .leftJoin(people, eq(people.id, workspacePins.authorId))
    .where(and(eq(workspacePins.workspaceId, workspaceId), isNull(workspacePins.resolvedAt)))
    .orderBy(desc(workspacePins.createdAt))
    .limit(PINS_MAX)
  return rows.map(({ p, name }) => ({
    id: p.id,
    kind: p.kind as WorkspacePin['kind'],
    elementId: p.elementId,
    text: p.text,
    authorName: name ?? null,
    versionN: p.versionN,
    createdAt: p.createdAt.toISOString(),
    resolvedAt: null,
  }))
}

/** `POST /workspaces/:id/pins`: a comment pinned to one element of the head version (a design's reviewer or editor). */
export async function addPin(deps: WorkDeps, me: Me, id: string, input: { elementId: string; text: string }): Promise<void> {
  await visibleWorkspace(deps.db, me, id)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const ws = await lockWorkspace(ctx.tx, id)
    if (ws.kind !== 'design') throw invalidState('not_design')
    await requireOpenWorkspace(ctx.tx, ws)
    const who = await canPin(ctx.tx, me, ws)
    if (!who.ok) throw forbidden()
    const head = WorkspaceModel.parse((await versionOf(ctx.tx, ws.id, ws.headN)).model)
    if (!findElement(head, input.elementId)) throw new HttpError(422, { error: 'bad_request', reason: 'unknown_element' })
    const [{ n } = { n: 0 }] = await ctx.tx.select({ n: sql<number>`count(*)::int` }).from(workspacePins).where(and(eq(workspacePins.workspaceId, ws.id), isNull(workspacePins.resolvedAt)))
    if (n >= PINS_MAX) throw invalidState('too_many_pins')
    const [pin] = await ctx.tx
      .insert(workspacePins)
      .values({ workspaceId: ws.id, kind: 'review', elementId: input.elementId, text: redactSecretsInProse(input.text), versionN: ws.headN, authorId: me.id, taskId: who.taskId })
      .returning({ id: workspacePins.id })
    await recordEvent(ctx, { type: 'workspace.pinned', projectId: ws.projectId, workItemId: ws.workItemId, taskId: who.taskId ?? ws.taskId, payload: { workspaceId: ws.id, pinId: pin!.id, elementId: input.elementId, kind: 'review' } })
  })
}

/** `POST /workspaces/:id/pins/:pinId/resolve`: an editor of the workspace, or the pin's author, marks it done. */
export async function resolvePin(deps: WorkDeps, me: Me, id: string, pinId: string): Promise<void> {
  await visibleWorkspace(deps.db, me, id)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const ws = await lockWorkspace(ctx.tx, id)
    const [pin] = await ctx.tx.select().from(workspacePins).where(and(eq(workspacePins.id, pinId), eq(workspacePins.workspaceId, ws.id)))
    if (!pin) throw notFound()
    if (pin.resolvedAt) return
    // The pin's author does not go through canEditWorkspace: an archived project's pins stay as they are (1.90.3), and a
    // finished or cancelled item's (1.116.2).
    await requireOpenWorkspace(ctx.tx, ws)
    if (pin.authorId !== me.id && !(await canEditWorkspace(ctx.tx, me, ws))) throw forbidden()
    await ctx.tx.update(workspacePins).set({ resolvedAt: sql`now()`, resolvedBy: me.id }).where(eq(workspacePins.id, pin.id))
    await recordEvent(ctx, { type: 'workspace.pin_resolved', projectId: ws.projectId, workItemId: ws.workItemId, taskId: ws.taskId, payload: { workspaceId: ws.id, pinId: pin.id, elementId: pin.elementId, kind: pin.kind } })
  })
}

/** The step a design sends a requirement gap back to: the `sendBackTo` step that holds the requirements workspace. */
async function sendBackStep(db: Conn, ws: WorkspaceRow): Promise<{ key: string; name: string; current: string | null } | null> {
  const [item] = await db.select().from(workItems).where(eq(workItems.id, ws.workItemId))
  if (!item || item.state !== 'active') return null
  const def = 'rollback' in db ? await definitionOf(db as Tx, item) : await (db as Db).transaction((tx) => definitionOf(tx, item))
  const [t] = ws.taskId ? await db.select({ stepKey: tasks.stepKey }).from(tasks).where(eq(tasks.id, ws.taskId)) : []
  const step = def.steps.find((s) => s.key === (t?.stepKey ?? item.currentStepKey))
  const back = step?.sendBackTo ?? []
  const to = def.steps.find((s) => back.includes(s.key) && s.tasks.some((x) => x.workspace === 'requirements')) ?? def.steps.find((s) => back.includes(s.key))
  if (!step || !to) return null
  return { key: to.key, name: to.name.th, current: item.currentStepKey === step.key ? step.key : null }
}

/**
 * `POST /workspaces/:id/send-back`: a requirement gap goes back to the BA with the element and why (§3.2 step 4),
 * through the step's own send-back (its rules on who may and how often). The requirements workspace gets a pin on the
 * element, so it opens with that element marked.
 */
export async function sendBackFromDesign(deps: WorkDeps, me: Me, id: string, input: { elementId: string; reason: string }): Promise<{ toStep: string }> {
  const ws0 = await visibleWorkspace(deps.db, me, id)
  if (ws0.kind !== 'design') throw invalidState('not_design')
  // Masked as chat messages are (1.89.0): the reason is kept on the item, the event and the BA's pin.
  const why = redactSecretsInProse(input.reason)
  let toStep = ''
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    // The editor right, the step and the element are read under the workspace lock (security review of #179, L4), so
    // a role removed or a head changed meanwhile cannot slip through. Locks in the order the open and draft paths take
    // them (re-review N1): the item, then the design workspace, then the requirements workspace.
    await lockItem(ctx.tx, ws0.workItemId)
    const ws = await lockWorkspace(ctx.tx, ws0.id)
    await requireOpenWorkspace(ctx.tx, ws)
    if (!(await canAgreeWorkspace(ctx.tx, me, ws))) throw forbidden()
    const step = await sendBackStep(ctx.tx, ws)
    if (!step?.current) throw invalidState('not_a_send_back_step')
    const head = WorkspaceModel.parse((await versionOf(ctx.tx, ws.id, ws.headN)).model)
    const found = findElement(head, input.elementId)
    const kind = kindOfId(input.elementId)
    if (!found || !kind || kindsFor('design').includes(kind)) throw new HttpError(422, { error: 'bad_request', reason: 'not_a_requirement' })
    const title = shown(found.el.title).replace(/\s+/g, ' ').slice(0, 200)
    const reason = `${input.elementId} ${title}: ${why}`.slice(0, 2000)
    await sendBackWorkItem(ctx, me, ws.workItemId, { toStep: step.key, reason, redoBetween: false })
    const r0 = await requirementsWorkspaceOf(ctx.tx, ws.workItemId)
    const rws = r0 ? await lockWorkspace(ctx.tx, r0.id) : null
    if (rws) {
      // The same cap as review pins (security review of #179, L3): the BA's banner shows every open pin.
      const [{ n } = { n: 0 }] = await ctx.tx.select({ n: sql<number>`count(*)::int` }).from(workspacePins).where(and(eq(workspacePins.workspaceId, rws.id), isNull(workspacePins.resolvedAt)))
      if (n >= PINS_MAX) throw invalidState('too_many_pins')
      await ctx.tx.insert(workspacePins).values({ workspaceId: rws.id, kind: 'sendback', elementId: input.elementId, text: why, versionN: rws.headN, authorId: me.id, taskId: ws.taskId })
    }
    await recordEvent(ctx, {
      type: 'workspace.sent_back',
      projectId: ws.projectId,
      workItemId: ws.workItemId,
      taskId: ws.taskId,
      reason: why,
      payload: { workspaceId: ws.id, elementId: input.elementId, toStep: step.key, requirementsId: rws?.id ?? null },
    })
    toStep = step.key
  })
  return { toStep }
}

// ---------------------------------------------------------------------------------------------------------------
// The view's extras

/** A design workspace's extras for its page (`WorkspaceView.design`). */
export async function designInfo(db: Db, me: Me, ws: WorkspaceRow, head: WorkspaceModel): Promise<DesignInfo> {
  const rws = await requirementsWorkspaceOf(db, ws.workItemId)
  const newer = rws?.agreedN && (head.basedOn?.workspaceId !== rws.id || (head.basedOn?.n ?? 0) < rws.agreedN) ? rws.agreedN : null
  const editor = await canAgreeWorkspace(db, me, ws)
  const step = editor ? await sendBackStep(db, ws) : null
  // Who may send back is the step's rule (sendBackWorkItem): a PM, or someone working an open task of the step.
  const [item] = await db.select({ projectId: workItems.projectId, streamId: workItems.streamId }).from(workItems).where(eq(workItems.id, ws.workItemId))
  const pm = !!item && (await isPmOrLead(db, me, item))
  const assignee = ws.taskId ? await assigneeOf(db, ws.taskId, me.id) : false
  const mayBack = !!step?.current && (pm || assignee)
  return {
    requirementsId: rws?.id ?? null,
    newerAgreedN: newer || null,
    canPin: (await canPin(db, me, ws)).ok,
    sendBackTo: mayBack && step ? { key: step.key, name: step.name } : null,
  }
}

async function assigneeOf(db: Conn, taskId: string, personId: string): Promise<boolean> {
  const [t] = await db.select({ a: tasks.assigneeId, s: tasks.state, sup: tasks.supersededAt }).from(tasks).where(eq(tasks.id, taskId))
  return !!t && t.a === personId && !t.sup && (t.s === 'open' || t.s === 'in_progress')
}
