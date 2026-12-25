import {
  answerOps,
  applyOps,
  contentChangedIds,
  opTargets,
  diffModels,
  emptyModel,
  findTemplateTask,
  type TemplateTask,
  type WorkspaceReadOnly,
  kindsFor,
  QuestionsData,
  redactSecretsInProse,
  RequirementsData,

  seedModel,
  WORKSPACE_DAILY_TURNS,
  WORKSPACE_FOLD_MS,
  WORKSPACE_MODEL_MAX_BYTES,
  WORKSPACE_VERSIONS_MAX,
  WS_OPS_MAX,
  WORKSPACE_PERSON_DAILY_TURNS,
  WorkspaceModel,
  type Me,
  type WorkspaceKind,
  type WorkspaceMessage,
  type WorkspaceView,
  type WorkspaceVersionSummary,
  type WsDiffEntry,
  type WsKind,
  type WsOp,
  type WsText,
  type WsVersionSource,
} from '@yoda/shared'
import { createHash } from 'node:crypto'
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { aiStepRuns, people, projects, tasks, workItems, workspaceAlternatives, workspaceMessages, workspaces, workspaceVersions } from '../db/schema.js'
import { isTaskTeammate } from '../work/teammates.js'
import { sensitiveDefectIds } from '../defects/ai-view.js'
import { restrictedRequest } from '../knowledge/capture.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { definitionOf, lockItem, memberRoles, taskDefinition } from '../work/engine.js'
import { staffSeesProject } from '../work/queries.js'
import { boundWorkspaces, draftWorkspaceOf, enableKindOf, workspaceKindOf } from './enabled.js'
import { bangkokDay } from '../work/briefing.js'
import { projectLanguages } from '../ai/language.js'
import type { AiGateway } from '../ai/gateway.js'
import { createDesignWorkspace, designDrafting, designInfo, openPins, queueDesignDraft } from './design.js'
import { askingOf, closeOpenAsks } from './asks.js'

/**
 * The requirements workspace (1.89.0, docs/design/requirements-workspace.md, phase 1): opening a workspace on a task,
 * its versions (every change is one), compare, restore and agree, and who may do what (§11).
 */

type Conn = Db | Tx
export type WorkspaceRow = typeof workspaces.$inferSelect
export type VersionRow = typeof workspaceVersions.$inferSelect
export type AlternativeRow = typeof workspaceAlternatives.$inferSelect

export type WorkspaceDeps = WorkDeps & { ai: Pick<AiGateway, 'available'> & Partial<AiGateway> }

/** An AI turn older than this is taken as lost (a crash): the next message may start one. */
export const TURN_STALE_MS = 10 * 60_000
/** Roles that may change the requirement besides the task's assignee (§11). */
const EDIT_ROLES = ['BA', 'PM', 'SA']

const unprocessable = (reason: string, missing?: string[]) => new HttpError(422, { error: 'bad_request', reason, ...(missing ? { missing } : {}) })

// ---------------------------------------------------------------------------------------------------------------
// Reading

export async function workspaceRow(db: Conn, id: string): Promise<WorkspaceRow> {
  const [row] = await db.select().from(workspaces).where(eq(workspaces.id, id))
  if (!row) throw notFound()
  return row
}

/** 404 unless `me` is staff who can see the workspace's project (requesters never see a workspace in phase 1). */
export async function visibleWorkspace(db: Conn, me: Me, id: string): Promise<WorkspaceRow> {
  if (!me.isStaff) throw notFound()
  const [row] = await db.select().from(workspaces).where(eq(workspaces.id, id))
  if (!row || !(await staffSeesProject(db, me, row.projectId))) throw notFound()
  return row
}

export async function versionOf(db: Conn, workspaceId: string, n: number): Promise<VersionRow> {
  const [v] = await db.select().from(workspaceVersions).where(and(eq(workspaceVersions.workspaceId, workspaceId), eq(workspaceVersions.n, n)))
  if (!v) throw notFound()
  return v
}

/**
 * The alternative (ทางเลือก, 1.93.0) a request works on: null for the main line. 404 when it is not this workspace's;
 * `open` refuses one that was parked or adopted (it can be looked at, not changed).
 */
export async function alternativeOf(db: Conn, ws: WorkspaceRow, id: string | null | undefined, opts: { open?: boolean } = {}): Promise<AlternativeRow | null> {
  if (!id) return null
  const [a] = await db.select().from(workspaceAlternatives).where(and(eq(workspaceAlternatives.id, id), eq(workspaceAlternatives.workspaceId, ws.id)))
  if (!a) throw notFound()
  if (opts.open && a.state !== 'open') throw invalidState('alternative_closed')
  return a
}

/** The head version number of a line (the main line's, or the alternative's). */
export const headOf = (ws: Pick<WorkspaceRow, 'headN'>, line: Pick<AlternativeRow, 'headN'> | null): number => (line ? line.headN : ws.headN)

/** The next version number of the workspace (versions of every line share one count). */
async function nextN(db: Conn, workspaceId: string): Promise<number> {
  const [r] = await db.select({ n: sql<number>`coalesce(max(${workspaceVersions.n}), 0)::int` }).from(workspaceVersions).where(eq(workspaceVersions.workspaceId, workspaceId))
  return (r?.n ?? 0) + 1
}

/** The task the workspace is worked on, when it is still the person's current work. */
async function liveTask(db: Conn, ws: WorkspaceRow) {
  if (!ws.taskId) return null
  const [t] = await db.select().from(tasks).where(eq(tasks.id, ws.taskId))
  if (!t || t.supersededAt || (t.state !== 'open' && t.state !== 'in_progress')) return null
  return t
}

/**
 * May `me` agree a version, ask the requester, send back, rebase or hand in (by role): an admin, a BA / PM / SA of the
 * project, or the assignee of its task (§11). 1.98.0: an added teammate edits but does not agree (D5).
 */
export async function canAgreeWorkspace(db: Conn, me: Me, ws: WorkspaceRow): Promise<boolean> {
  if (!me.isStaff) return false
  if (await workspaceClosed(db, ws)) return false
  if (me.isAdmin) return true
  const roles = (await memberRoles(db, ws.projectId, me.id)) ?? []
  if (roles.some((r) => EDIT_ROLES.includes(r))) return true
  const t = await liveTask(db, ws)
  return !!t && t.assigneeId === me.id
}

/**
 * 1.98.0: is `me` an added teammate (co-editor) who may work on the workspace now. 1.106.0: a workspace's teammates are
 * its task's (`isTaskTeammate`): an active row on the team of the live task's slot, still staff and a member of the
 * project, the project not archived, and the workspace bound to a live task (the edit right ends when the item moves
 * past the step).
 */
export async function isTeammate(db: Conn, me: Me, ws: WorkspaceRow): Promise<boolean> {
  const task = await liveTask(db, ws)
  return !!task && (await isTaskTeammate(db, me, task))
}

/** May `me` change the workspace: who may agree (by role, the owner), or an added teammate (1.98.0). */
export async function canEditWorkspace(db: Conn, me: Me, ws: WorkspaceRow): Promise<boolean> {
  if (await workspaceClosed(db, ws)) return false
  return (await canAgreeWorkspace(db, me, ws)) || (await isTeammate(db, me, ws))
}

async function requireEdit(db: Conn, me: Me, ws: WorkspaceRow): Promise<void> {
  if (!(await canEditWorkspace(db, me, ws))) {
    await requireOpenWorkspace(db, ws)
    throw forbidden()
  }
}

/** 1.98.0: agreeing, asking the requester, sending back and rebasing are the owner's and the role editors' (D5). */
export async function requireAgree(db: Conn, me: Me, ws: WorkspaceRow): Promise<void> {
  if (!(await canAgreeWorkspace(db, me, ws))) {
    await requireOpenWorkspace(db, ws)
    throw forbidden()
  }
}

/** Security review of #178 (L3): an archived project is read-only; its workspaces take no change, open or move. */
export async function projectArchived(db: Conn, projectId: string): Promise<boolean> {
  const [p] = await db.select({ status: projects.status }).from(projects).where(eq(projects.id, projectId))
  return p?.status === 'archived'
}

export async function requireOpenProject(db: Conn, projectId: string): Promise<void> {
  if (await projectArchived(db, projectId)) throw invalidState('project_archived')
}

/**
 * 1.116.2: why nobody may change the workspace now (null: it is open). An archived project, or its work item finished
 * (done) or cancelled: the requirement and the design of a closed item are a record, read only for everyone, admins
 * and the item's PMs too; the page shows it read only and says why.
 */
export async function workspaceClosed(db: Conn, ws: Pick<WorkspaceRow, 'projectId' | 'workItemId'>): Promise<WorkspaceReadOnly | null> {
  if (await projectArchived(db, ws.projectId)) return 'project_archived'
  const [item] = await db.select({ state: workItems.state }).from(workItems).where(eq(workItems.id, ws.workItemId))
  if (item?.state === 'done') return 'item_done'
  if (item?.state === 'cancelled') return 'item_cancelled'
  return null
}

/** 409 with the reason when the workspace is closed (an archived project, a finished or cancelled item). */
export async function requireOpenWorkspace(db: Conn, ws: Pick<WorkspaceRow, 'projectId' | 'workItemId'>): Promise<void> {
  const closed = await workspaceClosed(db, ws)
  if (closed) throw invalidState(closed)
}

/** Why the AI may not work on this workspace (null: it may): a "no AI" project, a sensitive or restricted item. */
export async function aiBlocked(db: Conn, ws: Pick<WorkspaceRow, 'projectId' | 'workItemId'>, ai: Pick<AiGateway, 'available'>): Promise<string | null> {
  const [p] = await db.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, ws.projectId))
  if (p?.noAi) return 'no_ai'
  const [item] = await db.select().from(workItems).where(eq(workItems.id, ws.workItemId))
  if (!item) return 'no_ai'
  if ((await sensitiveDefectIds(db, [item.id])).has(item.id)) return 'sensitive'
  const def = await db.transaction((tx) => definitionOf(tx, item))
  if (restrictedRequest(item, def)) return 'restricted'
  if (!ai.available('draft')) return 'ai_unavailable'
  return null
}

/**
 * The requester's questions task of the item (the newest attempt of a template task with the questions view) and its
 * accepted answers: the open questions link to it, and its answers come into the model as a version (§13 phase 1).
 */
async function questionsTaskOf(db: Conn, ws: WorkspaceRow): Promise<{ id: string; state: string; answers: QuestionsData | null } | null> {
  const [item] = await db.select().from(workItems).where(eq(workItems.id, ws.workItemId))
  if (!item) return null
  const def = await db.transaction((tx) => definitionOf(tx, item))
  const keys = def.steps.flatMap((s) => s.tasks.filter((t) => t.view === 'questions').map((t) => t.key))
  if (!keys.length) return null
  const [t] = await db
    .select({ id: tasks.id, state: tasks.state, result: tasks.result })
    .from(tasks)
    .where(and(eq(tasks.workItemId, ws.workItemId), inArray(tasks.templateTaskKey, keys), sql`${tasks.supersededAt} is null`))
    .orderBy(desc(tasks.createdAt))
    .limit(1)
  if (!t) return null
  const parsed = t.state === 'accepted' ? QuestionsData.safeParse((t.result as { data?: unknown } | null)?.data) : null
  return { id: t.id, state: t.state, answers: parsed?.success ? parsed.data : null }
}

/** AI turns left today: the workspace's and the person's limits, whichever is lower (D14). */
export async function turnsLeft(db: Conn, workspaceId: string, personId: string, day = bangkokDay()): Promise<number> {
  const count = async (cond: ReturnType<typeof eq>) =>
    (await db.select({ n: sql<number>`count(*)::int` }).from(workspaceMessages).where(and(cond, eq(workspaceMessages.askedAi, true), eq(workspaceMessages.day, day))))[0]?.n ?? 0
  const ws = await count(eq(workspaceMessages.workspaceId, workspaceId))
  const person = await count(eq(workspaceMessages.personId, personId))
  return Math.max(0, Math.min(WORKSPACE_DAILY_TURNS - ws, WORKSPACE_PERSON_DAILY_TURNS - person))
}

const turnBusy = (ws: WorkspaceRow, now = Date.now()) => !!ws.turnStartedAt && now - ws.turnStartedAt.getTime() < TURN_STALE_MS

/**
 * A version's content revision (security re-review of PR #187, N1): the hash of its model. A version's number stays
 * when a person's edit folds into it, its revision does not; the page sends the revision it built an edit on, so an
 * edit made on what the head was before a fold (another tab of the same person) is checked like one on an older version.
 */
export const modelRev = (m: WorkspaceModel): string => createHash('sha256').update(JSON.stringify(WorkspaceModel.parse(m))).digest('base64url').slice(0, 22)

async function names(db: Conn, ids: (string | null)[]): Promise<Map<string, string>> {
  const set = [...new Set(ids.filter((x): x is string => !!x))]
  if (!set.length) return new Map()
  const rows = await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, set))
  return new Map(rows.map((r) => [r.id, r.name]))
}

/** The columns of a version the history shows (never its model: a workspace may have hundreds of versions). */
const summaryColumns = {
  n: workspaceVersions.n,
  summary: workspaceVersions.summary,
  source: workspaceVersions.source,
  authorKind: workspaceVersions.authorKind,
  authorId: workspaceVersions.authorId,
  agreedAt: workspaceVersions.agreedAt,
  agreedBy: workspaceVersions.agreedBy,
  added: workspaceVersions.added,
  changed: workspaceVersions.changed,
  removed: workspaceVersions.removed,
  createdAt: workspaceVersions.createdAt,
  alternativeId: workspaceVersions.alternativeId,
}
type SummaryRow = Pick<VersionRow, keyof typeof summaryColumns>

/**
 * Did `personId` make one of the main line's versions after the agreed version before `n`, up to `n` (by hand, a
 * restore, or an AI turn they asked for)? Security review of #189, L4: an agreement by the version's own editor is
 * shown as such in the history and on the timeline.
 */
export function editedSinceAgreed(versions: Pick<SummaryRow, 'n' | 'authorId' | 'agreedAt' | 'alternativeId'>[], n: number, personId: string | null): boolean {
  if (!personId) return false
  const main = versions.filter((v) => !v.alternativeId)
  const from = Math.max(0, ...main.filter((v) => v.n < n && v.agreedAt).map((v) => v.n))
  return main.some((v) => v.n > from && v.n <= n && v.authorId === personId)
}

function summaryOf(v: SummaryRow, who: Map<string, string>, all: SummaryRow[] = []): WorkspaceVersionSummary {
  return {
    n: v.n,
    summary: v.summary,
    source: v.source as WsVersionSource,
    authorKind: v.authorKind as WorkspaceVersionSummary['authorKind'],
    authorName: v.authorId ? (who.get(v.authorId) ?? null) : null,
    authorId: v.authorId,
    agreedAt: v.agreedAt?.toISOString() ?? null,
    agreedByName: v.agreedBy ? (who.get(v.agreedBy) ?? null) : null,
    agreedByEditor: !!v.agreedAt && editedSinceAgreed(all, v.n, v.agreedBy),
    added: v.added,
    changed: v.changed,
    removed: v.removed,
    createdAt: v.createdAt.toISOString(),
    alternativeId: v.alternativeId,
  }
}

/** The messages of the chat, oldest first (the last 200), with the AI's steps. */
async function messagesOf(db: Conn, workspaceId: string): Promise<WorkspaceMessage[]> {
  const rows = await db
    .select({ m: workspaceMessages, steps: aiStepRuns.steps })
    .from(workspaceMessages)
    .leftJoin(aiStepRuns, eq(aiStepRuns.id, workspaceMessages.aiRunId))
    .where(and(eq(workspaceMessages.workspaceId, workspaceId), eq(workspaceMessages.purpose, 'chat')))
    .orderBy(desc(workspaceMessages.createdAt), desc(workspaceMessages.id))
    .limit(200)
  const who = await names(db, rows.map((r) => r.m.personId))
  return rows.reverse().map(({ m, steps }) => ({
    id: m.id,
    authorKind: m.authorKind as 'person' | 'ai',
    authorName: m.authorKind === 'person' && m.personId ? (who.get(m.personId) ?? null) : null,
    authorId: m.authorKind === 'person' ? m.personId : null,
    text: m.text,
    versionN: m.versionN,
    steps: m.authorKind === 'ai' ? (steps ?? []).map((s) => ({ kind: s.kind, label: s.label, status: s.status })) : [],
    createdAt: m.createdAt.toISOString(),
    alternativeId: m.alternativeId,
  }))
}

/**
 * `GET /workspaces/:id`: the head version, the history, the chat and what the viewer may do. With `line` (1.93.0), the
 * head and the model are the alternative's.
 */
export async function workspaceView(deps: Pick<WorkspaceDeps, 'db' | 'ai' | 'config'>, me: Me, id: string, opts: { line?: string | null } = {}): Promise<WorkspaceView> {
  const { db } = deps
  const ws0 = await visibleWorkspace(db, me, id)
  const line = await alternativeOf(db, ws0, opts.line)
  // The page works on the line's head as if it were the workspace's (its edits and turns name the line).
  const ws = line ? { ...ws0, headN: line.headN } : ws0
  const [item] = await db.select({ title: workItems.title }).from(workItems).where(eq(workItems.id, ws.workItemId))
  const [project] = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, ws.projectId))
  const versions = await db.select(summaryColumns).from(workspaceVersions).where(eq(workspaceVersions.workspaceId, ws.id)).orderBy(asc(workspaceVersions.n))
  const [head] = await db.select({ model: workspaceVersions.model }).from(workspaceVersions).where(and(eq(workspaceVersions.workspaceId, ws.id), eq(workspaceVersions.n, ws.headN)))
  const who = await names(db, versions.flatMap((v) => [v.authorId, v.agreedBy]))
  const canEdit = await canEditWorkspace(db, me, ws)
  const closed = await workspaceClosed(db, ws)
  const blocked = await aiBlocked(db, ws, deps.ai)
  const task = await liveTask(db, ws)
  const langs = await projectLanguages(db, deps.config, ws.projectId)
  // 1.92.0: a design has no requester's questions task; its extras and pins.
  const qt = ws.kind === 'requirements' ? await questionsTaskOf(db, ws) : null
  const headModel = head ? WorkspaceModel.parse(head.model) : emptyModel()
  return {
    id: ws.id,
    kind: ws.kind as WorkspaceKind,
    workItemId: ws.workItemId,
    workItemTitle: item?.title ?? '',
    projectId: ws.projectId,
    projectName: project?.name ?? '',
    taskId: ws.taskId,
    // Re-review N2: not in an archived project (canEdit is false there).
    // 1.95.1: a design turned on from a review or an approval is not handed in there (that task's decision is).
    canHandOff: canEdit && !!task && task.assigneeId === me.id && task.type === 'human',
    headN: ws.headN,
    headRev: modelRev(headModel),
    agreedN: ws.agreedN,
    model: headModel,
    versions: versions.map((v) => summaryOf(v, who, versions)),
    messages: await messagesOf(db, ws.id),
    canEdit,
    // 1.116.2: why the viewer may not change it (the page's read-only note).
    readOnly: canEdit ? null : (closed ?? 'not_editor'),
    ai: {
      available: canEdit && !blocked,
      // 1.116.2: a closed workspace says why (the item finished or cancelled, the project archived), not "not an editor".
      reason: !canEdit ? (closed ?? 'not_editor') : blocked,
      turnsLeft: canEdit ? await turnsLeft(db, ws.id, me.id) : 0,
      busy: turnBusy(ws),
    },
    teamLang: langs.team,
    questionsTask: qt ? { id: qt.id, state: qt.state, newAnswers: head && !line ? answerOps(headModel, qt.answers).length : 0 } : null,
    pins: await openPins(db, ws.id),
    design: ws.kind === 'design' ? await designInfo(db, me, ws, headModel) : null,
    asking: await askingOf(db, ws, { canAgree: canEdit && (await canAgreeWorkspace(db, me, ws)), live: !!task }),
    // 1.94.0: the AI's first draft is running (a turn with only the seed so far). 1.117.8: a design's automatic
    // first draft is queued or running on a seeded (or rebased-only) workspace.
    drafting: ws.kind === 'design' ? await designDrafting(db, ws, headModel, versions, turnBusy(ws)) : turnBusy(ws) && versions.every((v) => v.source === 'seed'),
  }
}

/** `GET /workspaces/:id/versions/:n`. */
export async function workspaceVersion(db: Db, me: Me, id: string, n: number): Promise<{ n: number; model: WorkspaceModel }> {
  const ws = await visibleWorkspace(db, me, id)
  const v = await versionOf(db, ws.id, n)
  return { n, model: WorkspaceModel.parse(v.model) }
}

/** `GET /workspaces/:id/diff?from=&to=`: what changed between two versions. */
export async function workspaceDiff(db: Db, me: Me, id: string, from: number, to: number): Promise<{ from: number; to: number; changes: WsDiffEntry[] }> {
  const ws = await visibleWorkspace(db, me, id)
  const a = await versionOf(db, ws.id, from)
  const b = await versionOf(db, ws.id, to)
  return { from, to, changes: diffModels(WorkspaceModel.parse(a.model), WorkspaceModel.parse(b.model)) }
}

// ---------------------------------------------------------------------------------------------------------------
// Opening (seeding version 1)

/** The newest accepted result of the item with this view's fields (the BA step's draft, the requester's answers). */
async function latestData<V extends 'requirements' | 'questions'>(tx: Tx, workItemId: string, view: V) {
  const rows = await tx
    .select({ result: tasks.result })
    .from(tasks)
    .where(and(eq(tasks.workItemId, workItemId), eq(tasks.state, 'accepted')))
    .orderBy(desc(tasks.updatedAt))
  for (const r of rows) {
    const d = (r.result as { data?: { view?: string } } | null)?.data
    if (d?.view !== view) continue
    const parsed = (view === 'requirements' ? RequirementsData : QuestionsData).safeParse(d)
    if (parsed.success) return parsed.data as V extends 'requirements' ? RequirementsData : QuestionsData
  }
  return null
}

/**
 * Does opening the workspace on `task` move it there (security review of #176, M2): only a newer, live attempt of the
 * task (a send-back), or a person's task of the step from a review or an approval (#189 N2), opened by its assignee or
 * by someone who may change the requirement. An older or closed attempt never takes it back, and a viewer's open
 * changes nothing.
 */
async function takesOver(tx: Tx, me: Me, ws: WorkspaceRow, task: typeof tasks.$inferSelect): Promise<boolean> {
  if (task.supersededAt || (task.state !== 'open' && task.state !== 'in_progress')) return false
  if (task.assigneeId !== me.id && !(await canAgreeWorkspace(tx, me, ws))) return false
  if (!ws.taskId) return true
  const [current] = await tx.select({ createdAt: tasks.createdAt, type: tasks.type, stepKey: tasks.stepKey, workItemId: tasks.workItemId }).from(tasks).where(eq(tasks.id, ws.taskId))
  if (!current) return true
  // Security review of #189, N2: a design turned on from a review or an approval (an item from before 1.92.0) goes to
  // the person's design task of the same step when they open it, whichever was made first, so they can hand it in.
  if (task.type === 'human' && (current.type === 'review' || current.type === 'approval') && current.stepKey === task.stepKey && current.workItemId === task.workItemId) return true
  return current.createdAt.getTime() < task.createdAt.getTime()
}

/** Makes the item's workspace with version 1 seeded by code from the AI draft's fields and the requester's answers. */
async function createWorkspace(ctx: WorkCtx, createdBy: string | null, item: { id: string; projectId: string }, kind: WorkspaceKind, taskId: string | null): Promise<WorkspaceRow> {
  const { tx } = ctx
  const model = seedModel({ requirements: await latestData(tx, item.id, 'requirements'), answers: await latestData(tx, item.id, 'questions') })
  const [ws] = await tx.insert(workspaces).values({ projectId: item.projectId, workItemId: item.id, kind, taskId, headN: 1, createdBy }).returning()
  const counts = diffModels(emptyModel(), model)
  await tx.insert(workspaceVersions).values({
    workspaceId: ws!.id,
    n: 1,
    model,
    summary: 'ฉบับแรก: จากร่างข้อกำหนดและคำตอบของผู้ขอ',
    source: 'seed',
    authorKind: 'system',
    added: counts.length,
  })
  await recordEvent(ctx, { type: 'workspace.opened', projectId: item.projectId, workItemId: item.id, taskId, payload: { workspaceId: ws!.id, taskId } })
  return ws!
}

/** The newest attempt of a template task of the item (the task a workspace opened from its draft is bound to). */
async function newestAttempt(tx: Tx, workItemId: string, stepKey: string, templateTaskKey: string) {
  const [t] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.workItemId, workItemId), eq(tasks.stepKey, stepKey), eq(tasks.templateTaskKey, templateTaskKey), isNull(tasks.supersededAt)))
    .orderBy(desc(tasks.attempt), desc(tasks.createdAt))
    .limit(1)
  return t ?? null
}

/**
 * `POST /tasks/:id/workspace`: the workspace of the task's work item (created on first open, version 1 seeded by code
 * from the AI draft's fields and the requester's answers). Staff who see the project; only a task whose template asks
 * for the workspace, one it was turned on for (1.90.3), or the AI draft that feeds such a task (1.90.3: opened from the
 * draft's page, bound to the newest attempt of the person's task, never moved by it).
 */
export async function openWorkspace(deps: WorkspaceDeps, me: Me, taskId: string): Promise<{ id: string }> {
  if (!me.isStaff) throw notFound()
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId))
    if (!task || !(await staffSeesProject(tx, me, task.projectId))) throw notFound()
    const item = await lockItem(tx, task.workItemId)
    const def = await taskDefinition(tx, task, item)
    const bound = (await boundWorkspaces(tx, [item.id])).get(item.id) ?? []
    const own = workspaceKindOf(def, task.stepKey, task.templateTaskKey, bound)
    const draft = own ? null : draftWorkspaceOf(def, task.stepKey, task.templateTaskKey, bound)
    const kind = own ?? draft?.kind
    if (!kind) throw invalidState('no_workspace')
    const [existing] = await tx.select().from(workspaces).where(and(eq(workspaces.workItemId, item.id), eq(workspaces.kind, kind)))
    // 1.92.0: a review or approval task opens the workspace to read and pin; it never makes one or takes it over.
    const reviewing = task.type === 'review' || task.type === 'approval'
    if (existing) {
      // Reading an archived project's workspace is fine; it is never moved there (security review of #178, L3). A review
      // or approval task (1.92.0) reads and pins; it never takes the workspace over.
      if (own && !reviewing && existing.taskId !== task.id && !(await projectArchived(tx, item.projectId)) && (await takesOver(tx, me, existing, task))) await moveWorkspace(ctx, existing, task)
      // 1.117.8: a design workspace still only its seed gets the automatic first AI draft when it is opened.
      if (kind === 'design') await queueDesignDraft(ctx, deps, existing, own && !reviewing ? task.id : existing.taskId)
      return { id: existing.id }
    }
    if (reviewing) throw invalidState('no_workspace')
    await requireOpenProject(tx, item.projectId)
    const bindTo = own ? task : await newestAttempt(tx, item.id, task.stepKey, draft!.templateTaskKey)
    if (kind === 'design') {
      if (!bindTo) throw invalidState('no_workspace')
      const id = await createDesignWorkspace(ctx, deps.config, item, bindTo, me.id)
      const [ws] = await tx.select().from(workspaces).where(eq(workspaces.id, id))
      await queueDesignDraft(ctx, deps, ws!, bindTo.id)
      return { id }
    }
    return { id: (await createWorkspace(ctx, me.id, item, kind, bindTo?.id ?? null)).id }
  })
}

/**
 * `POST /tasks/:id/workspace/enable` (1.90.3): turns the requirements workspace on for a person's requirements task of a
 * work item on a workflow version from before 1.89.0, without restarting it. The task's PM, an admin or its assignee;
 * the task open or in progress and its newest attempt; its template does not have the workspace already. Opens the
 * workspace bound to the task (seeded as on first open), which from then on counts as the switch for that template
 * task. Recorded as `workspace.enabled`.
 *
 * 1.95.1: the same for the design workspace on an item on a version from before 1.92.0 (`enableKindOf`), from the SA
 * step's design draft (the AI task), its DEV review or its approval: also an SA of the project. From a review, an
 * approval or a person's task the design is bound to that task; from the AI draft (in any state while the item is in
 * that step) to the step's newest live design task that is not AI, a person's first (`409 no_design_task` when none is
 * open yet). The design is seeded as on a new item (the agreed requirement and the exploration report) and opens from
 * the step's other design tasks too. A design bound to a review or an approval is worked and agreed there; it is not
 * handed in (that task's decision is), its document is downloaded.
 */
export async function enableWorkspace(deps: WorkspaceDeps, me: Me, taskId: string): Promise<{ id: string }> {
  if (!me.isStaff) throw notFound()
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    // Security review of #178 (M2): lock the item first, then read the task under the lock (as the engine's lockTask),
    // so a reassignment, submit or send-back that commits meanwhile is seen by the checks below.
    const [ref] = await tx.select({ workItemId: tasks.workItemId, projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, taskId))
    if (!ref || !(await staffSeesProject(tx, me, ref.projectId))) throw notFound()
    const item = await lockItem(tx, ref.workItemId)
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update')
    if (!task) throw notFound()
    // Security review of #189, N1: who may act is checked before anything about the task's template is told.
    const roles = (await memberRoles(tx, task.projectId, me.id)) ?? []
    const allowed = (k: WorkspaceKind | null) => me.isAdmin || roles.includes('PM') || (k === 'design' && roles.includes('SA')) || task.assigneeId === me.id
    if (!allowed('design')) throw forbidden()
    const def = await taskDefinition(tx, task, item)
    const tt = def ? findTemplateTask(def, task.stepKey, task.templateTaskKey) : undefined
    const kind = def && tt && !tt.workspace ? enableKindOf(def, tt, task.stepKey) : null
    // An SA alone may turn on only the design.
    if (!allowed(kind)) throw forbidden()
    if (tt?.workspace) throw invalidState('workspace_on')
    if (!kind) throw invalidState('workspace_not_requirements')
    // L3: an archived project takes no new workspace.
    await requireOpenProject(tx, task.projectId)
    // L1: the item still takes work and the task is in its current step.
    if (item.state !== 'active' || task.stepKey !== item.currentStepKey) throw invalidState()
    if (task.supersededAt) throw invalidState()
    const live = (t: typeof tasks.$inferSelect) => !t.supersededAt && (t.state === 'open' || t.state === 'in_progress')
    // The task the workspace is bound to: this one, or for the design's AI draft the step's live design task, a
    // person's first. #189 N2: from a review or an approval too, a live person's design task of the step is preferred
    // (the design is worked and handed in there); only without one is it bound to the review or approval itself.
    let bindTo = task
    if (task.type === 'ai' || (kind === 'design' && task.type !== 'human')) {
      const step = def!.steps.find((s) => s.key === task.stepKey)!
      const order = (t: TemplateTask) => ['human', 'review', 'approval'].indexOf(t.type)
      const keys = step.tasks
        .filter((t) => (task.type === 'ai' ? t.type !== 'ai' : t.type === 'human') && enableKindOf(def!, t, step.key) === 'design')
        .sort((a, b) => order(a) - order(b))
      let found: typeof tasks.$inferSelect | null = null
      for (const k of keys) {
        const t = await newestAttempt(tx, item.id, step.key, k.key)
        if (t && live(t)) {
          found = t
          break
        }
      }
      if (found) bindTo = found
      else if (task.type === 'ai') throw invalidState('no_design_task')
    }
    if (bindTo.id === task.id && !live(task)) throw invalidState()
    const [existing] = await tx.select().from(workspaces).where(and(eq(workspaces.workItemId, item.id), eq(workspaces.kind, kind)))
    let id: string
    let from: string | null = null
    if (existing) {
      const [cur] = existing.taskId ? await tx.select().from(tasks).where(eq(tasks.id, existing.taskId)) : []
      if (cur && cur.stepKey === bindTo.stepKey && cur.templateTaskKey === bindTo.templateTaskKey) {
        // Already on for this template task. L2: an older attempt holding it hands it to this live one by the
        // takes-over rule (as opening does), recorded; nothing more is turned on.
        if (cur.id !== bindTo.id && (await takesOver(tx, me, existing, bindTo))) await moveWorkspace(ctx, existing, bindTo)
        if (kind === 'design') await queueDesignDraft(ctx, deps, existing, bindTo.id)
        return { id: existing.id }
      }
      // 1.95.1: a design already on in this step opens from every design task of it. #189 N2: one held by a review or
      // an approval moves to the step's live person's design task (takesOver).
      if (kind === 'design' && cur && cur.stepKey === bindTo.stepKey) {
        if (bindTo.type === 'human' && cur.type !== 'human' && (await takesOver(tx, me, existing, bindTo))) await moveWorkspace(ctx, existing, bindTo)
        await queueDesignDraft(ctx, deps, existing, bindTo.id)
        return { id: existing.id }
      }
      // M1: another live task (a different template task) keeps it; only a closed, superseded or gone one gives it up.
      if (cur && live(cur)) throw invalidState('workspace_bound')
      // Re-review N1: after a send-back the binding is a superseded attempt; its live successor still holds it.
      if (cur) {
        const next = await newestAttempt(tx, item.id, cur.stepKey, cur.templateTaskKey)
        if (next && (next.state === 'open' || next.state === 'in_progress')) throw invalidState('workspace_bound')
      }
      from = existing.taskId
      await moveWorkspace(ctx, existing, bindTo)
      id = existing.id
    } else if (kind === 'design') {
      id = await createDesignWorkspace(ctx, deps.config, item, bindTo, me.id)
    } else {
      id = (await createWorkspace(ctx, me.id, item, kind, bindTo.id)).id
    }
    await recordEvent(ctx, {
      type: 'workspace.enabled',
      projectId: item.projectId,
      workItemId: item.id,
      taskId: bindTo.id,
      payload: { workspaceId: id, ...(kind === 'design' ? { kind } : {}), taskId: bindTo.id, stepKey: bindTo.stepKey, templateTaskKey: bindTo.templateTaskKey, from, ...(bindTo.id !== task.id ? { fromTask: task.id } : {}) },
    })
    if (kind === 'design') {
      const [ws] = await tx.select().from(workspaces).where(eq(workspaces.id, id))
      await queueDesignDraft(ctx, deps, ws!, bindTo.id)
    }
    return { id }
  })
}

/** Binds the workspace to `task`, recording where it came from (`workspace.task_changed`); its open ask closes. */
async function moveWorkspace(ctx: WorkCtx, ws: WorkspaceRow, task: typeof tasks.$inferSelect): Promise<void> {
  await ctx.tx.update(workspaces).set({ taskId: task.id, updatedAt: sql`now()` }).where(eq(workspaces.id, ws.id))
  await recordEvent(ctx, { type: 'workspace.task_changed', projectId: ws.projectId, workItemId: ws.workItemId, taskId: task.id, payload: { workspaceId: ws.id, from: ws.taskId, to: task.id } })
  // An ask of the earlier task never comes back to life on the new one (security review of PR #182, L2).
  await closeOpenAsks(ctx, ws.id)
}

/**
 * The item's workspace of `kind`, created when there is none (the item row is locked by the caller): version 1 seeded
 * by code from the AI draft's fields and the requester's answers (older workflows), else empty. 1.94.0: also made by the
 * system when a BA step's workspace task starts (`createdBy` null), before the AI's first draft.
 */
export async function ensureWorkspace(ctx: WorkCtx, item: { id: string; projectId: string }, kind: WorkspaceKind, taskId: string, createdBy: string | null): Promise<{ ws: WorkspaceRow; created: boolean }> {
  const [existing] = await ctx.tx.select().from(workspaces).where(and(eq(workspaces.workItemId, item.id), eq(workspaces.kind, kind)))
  if (existing) return { ws: existing, created: false }
  return { ws: await createWorkspace(ctx, createdBy, item, kind, taskId), created: true }
}

// ---------------------------------------------------------------------------------------------------------------
// Making versions

/**
 * An AI turn's operations on the head that landed while the AI worked (security review of PR #187, M1). They go on top
 * of the newer head only when they all still apply and none of them touches an element whose content changed meanwhile;
 * else `null`: the turn is refused, never kept on its start-based model (that would quietly undo the person's edit).
 * A box someone only moved is not a change of content: the turn still rebases over it, keeping the new position.
 */
export function rebaseTurn(start: WorkspaceModel, now: WorkspaceModel, ops: readonly WsOp[], texts: readonly WsText[], kinds: readonly WsKind[]): WorkspaceModel | null {
  const moved = contentChangedIds(diffModels(start, now))
  if (ops.flatMap(opTargets).some((x) => moved.has(x))) return null
  // A turn's batches together may hold more than one request may (1.117.21: a full first draft does).
  const re = applyOps(now, ops, 'ai', kinds, Math.max(WS_OPS_MAX, ops.length))
  if (re.problems.length) return null
  // The re-applied texts are new objects: carry the translations over.
  const tr = new Map(texts.map((t) => [t.en, t.team]))
  for (const t of re.texts) t.team = tr.get(t.en) ?? t.team
  return re.model
}

/** A one-line summary of a change, in the team language (built by code from the diff). */
export function changeSummary(changes: readonly WsDiffEntry[], lang: 'th' | 'en' = 'th'): string {
  const words = lang === 'th' ? { added: 'เพิ่ม', changed: 'แก้', removed: 'ลบ', none: 'ไม่มีการเปลี่ยนแปลง' } : { added: 'added', changed: 'changed', removed: 'removed', none: 'no change' }
  const part = (c: WsDiffEntry['change']) => {
    const list = changes.filter((x) => x.change === c).map((x) => x.id)
    if (!list.length) return null
    return `${words[c]} ${list.slice(0, 4).join(', ')}${list.length > 4 ? ` +${list.length - 4}` : ''}`
  }
  return [part('added'), part('changed'), part('removed')].filter(Boolean).join(' · ') || words.none
}

export type NewVersion = {
  model: WorkspaceModel
  ops: WsOp[]
  source: WsVersionSource
  authorKind: 'person' | 'ai' | 'system'
  authorId: string | null
  summary: string | null
  aiRunId?: string | null
  /** Fold into the head when it is the same person's edit of the last minute (§3.1). */
  fold?: boolean
  /** The requester's questions task whose answers came in (source `answers`), recorded on the event. */
  questionsTaskId?: string | null
  /** 1.93.0: the alternative the version goes on (locked by the caller); null or absent: the main line. */
  line?: AlternativeRow | null
}

/**
 * Keeps a new version as the head (the workspace row must be locked). Returns its number, or null when nothing
 * changed. A fold replaces the head instead when the same person edited it in the last minute and it is not agreed.
 */
export async function putVersion(ctx: WorkCtx, ws: WorkspaceRow, v: NewVersion, lang: 'th' | 'en' = 'th'): Promise<number | null> {
  const { tx } = ctx
  const line = v.line ?? null
  const head = await versionOf(tx, ws.id, headOf(ws, line))
  const headModel = WorkspaceModel.parse(head.model)
  // 1.125.1: a design moved onto a newer requirement version is a change even when no element differs: its mock screens
  // are that version's.
  const rebased = headModel.basedOn?.workspaceId !== v.model.basedOn?.workspaceId || headModel.basedOn?.n !== v.model.basedOn?.n
  if (!rebased && !diffModels(headModel, v.model).length) return null
  // Id counters only move forward: a restored or adopted model keeps the head's, so an id is never given to a second
  // element (security re-review of PR #182, N4: a reused id could take an answer meant for another question).
  const seq = { ...v.model.seq }
  for (const [k, n] of Object.entries(headModel.seq)) seq[k] = Math.max(seq[k] ?? 0, n)
  v = { ...v, model: { ...v.model, seq } }
  if (Buffer.byteLength(JSON.stringify(v.model)) > WORKSPACE_MODEL_MAX_BYTES) throw unprocessable('model_too_large')
  const folds =
    v.fold &&
    head.n > 1 &&
    head.source === 'edit' &&
    v.source === 'edit' &&
    head.authorId === v.authorId &&
    // Only a version of the same line folds (an alternative starts on a version of the line it was forked from).
    (head.alternativeId ?? null) === (line?.id ?? null) &&
    !head.agreedAt &&
    Date.now() - head.updatedAt.getTime() < WORKSPACE_FOLD_MS &&
    // While the AI works, never into the version the turn started from (security re-review of PR #187, M1-R: the
    // head the turn read stays as it was in the history); the person's edits made during the turn fold into each other
    // as usual, so a long turn does not fill the history up with one version per drag (re-review 2, R2).
    (!turnBusy(ws) || head.createdAt.getTime() >= ws.turnStartedAt!.getTime())
  const base = folds ? WorkspaceModel.parse((await lineVersionBefore(tx, ws.id, head.n, line)).model) : headModel
  // A box only moved is in the history but not counted as a change of the content (1.97.0).
  const changes = diffModels(base, v.model)
  const content = changes.filter((c) => !c.layout)
  const counts = {
    added: content.filter((c) => c.change === 'added').length,
    changed: content.filter((c) => c.change === 'changed').length,
    removed: content.filter((c) => c.change === 'removed').length,
  }
  const summary = (v.summary?.trim() || changeSummary(content.length ? content : changes, lang)).slice(0, 300)
  let n: number
  if (folds) {
    n = head.n
    await tx
      .update(workspaceVersions)
      // The introduction was written for the model before this change: it is written again on the next preview.
      .set({ model: v.model, ops: [...(head.ops ?? []), ...v.ops].slice(-200), summary, ...counts, intro: null, updatedAt: sql`now()` })
      .where(eq(workspaceVersions.id, head.id))
  } else {
    await makeRoom(ctx, ws)
    n = await nextN(tx, ws.id)
    await tx.insert(workspaceVersions).values({
      workspaceId: ws.id,
      n,
      model: v.model,
      ops: v.ops,
      summary,
      source: v.source,
      authorKind: v.authorKind,
      authorId: v.authorId,
      aiRunId: v.aiRunId ?? null,
      alternativeId: line?.id ?? null,
      ...counts,
    })
    if (line) {
      await tx.update(workspaceAlternatives).set({ headN: n, updatedAt: sql`now()` }).where(eq(workspaceAlternatives.id, line.id))
      line.headN = n
      await tx.update(workspaces).set({ updatedAt: sql`now()` }).where(eq(workspaces.id, ws.id))
    } else {
      await tx.update(workspaces).set({ headN: n, updatedAt: sql`now()` }).where(eq(workspaces.id, ws.id))
    }
  }
  await recordEvent(ctx, {
    type: 'workspace.version_created',
    projectId: ws.projectId,
    workItemId: ws.workItemId,
    taskId: ws.taskId,
    actorKind: v.authorKind === 'system' ? 'system' : v.authorKind,
    payload: { workspaceId: ws.id, n, source: v.source, summary, ...(v.questionsTaskId ? { questionsTaskId: v.questionsTaskId } : {}), ...(line ? { alternativeId: line.id } : {}) },
  })
  return n
}

/** The newest version before `n` (numbers have gaps once old versions are pruned). */
async function versionBefore(db: Conn, workspaceId: string, n: number): Promise<VersionRow> {
  const [v] = await db
    .select()
    .from(workspaceVersions)
    .where(and(eq(workspaceVersions.workspaceId, workspaceId), lt(workspaceVersions.n, n)))
    .orderBy(desc(workspaceVersions.n))
    .limit(1)
  if (!v) throw notFound()
  return v
}

/** The version before `n` on the same line (an alternative's first version follows the version it was forked from). */
/**
 * What a fold changed in `baseV` since the page read it at `rev` (security re-review of PR #187, N1; required since
 * 1.98.0, R1): nothing when the page read the version as it is now. Another tab, or a teammate whose edit folded into
 * the same version, leaves the page on what the version was before, so every change of the fold counts as changed since.
 */
export async function refoldedSince(db: Conn, workspaceId: string, baseV: VersionRow, rev: string, line: AlternativeRow | null): Promise<WsDiffEntry[]> {
  const baseModel = WorkspaceModel.parse(baseV.model)
  if (rev === modelRev(baseModel)) return []
  // No version before it (a revision that never was): every element counts as changed, so a clash is refused.
  const before = await lineVersionBefore(db, workspaceId, baseV.n, line).catch(() => null)
  return diffModels(before ? WorkspaceModel.parse(before.model) : emptyModel(), baseModel)
}

export async function lineVersionBefore(db: Conn, workspaceId: string, n: number, line: AlternativeRow | null): Promise<VersionRow> {
  const [v] = await db
    .select()
    .from(workspaceVersions)
    .where(and(eq(workspaceVersions.workspaceId, workspaceId), lt(workspaceVersions.n, n), line ? eq(workspaceVersions.alternativeId, line.id) : sql`${workspaceVersions.alternativeId} is null`))
    .orderBy(desc(workspaceVersions.n))
    .limit(1)
  if (v) return v
  return line ? versionOf(db, workspaceId, line.fromN) : versionBefore(db, workspaceId, n)
}

/** Versions pruned at once when a workspace is full. */
export const WORKSPACE_PRUNE_BATCH = 50

/**
 * Makes room for a new version when the workspace keeps `WORKSPACE_VERSIONS_MAX` (security re-review of #176, L-2):
 * the oldest versions go, not agreed ones first, never version 1, the head, the newest agreed one or one handed in.
 * Messages that linked a pruned version lose the link. Recorded as `workspace.versions_pruned`. Refused
 * (`too_many_versions`) only when nothing may go.
 */
async function makeRoom(ctx: WorkCtx, ws: WorkspaceRow): Promise<void> {
  const { tx } = ctx
  const [{ count } = { count: 0 }] = await tx.select({ count: sql<number>`count(*)::int` }).from(workspaceVersions).where(eq(workspaceVersions.workspaceId, ws.id))
  if (count < WORKSPACE_VERSIONS_MAX) return
  const handed = await tx
    .select({ n: sql<number>`(${tasks.result}->'workspace'->>'versionN')::int` })
    .from(tasks)
    .where(sql`${tasks.result}->'workspace'->>'workspaceId' = ${ws.id}`)
  const lines = await tx.select({ headN: workspaceAlternatives.headN, fromN: workspaceAlternatives.fromN }).from(workspaceAlternatives).where(eq(workspaceAlternatives.workspaceId, ws.id))
  const keep = [1, ws.headN, ...(ws.agreedN ? [ws.agreedN] : []), ...handed.map((h) => h.n).filter((x) => Number.isInteger(x)), ...lines.flatMap((l) => [l.headN, l.fromN])]
  const gone = await tx
    .select({ id: workspaceVersions.id, n: workspaceVersions.n })
    .from(workspaceVersions)
    .where(and(eq(workspaceVersions.workspaceId, ws.id), notInArray(workspaceVersions.n, keep)))
    .orderBy(sql`${workspaceVersions.agreedAt} is not null`, asc(workspaceVersions.n))
    .limit(Math.max(WORKSPACE_PRUNE_BATCH, count - WORKSPACE_VERSIONS_MAX + 1))
  if (!gone.length) throw new HttpError(409, { error: 'invalid_state', reason: 'too_many_versions' })
  const ns = gone.map((g) => g.n)
  await tx.update(workspaceMessages).set({ versionN: null }).where(and(eq(workspaceMessages.workspaceId, ws.id), inArray(workspaceMessages.versionN, ns)))
  await tx.delete(workspaceVersions).where(inArray(workspaceVersions.id, gone.map((g) => g.id)))
  await recordEvent(ctx, {
    type: 'workspace.versions_pruned',
    projectId: ws.projectId,
    workItemId: ws.workItemId,
    taskId: ws.taskId,
    payload: { workspaceId: ws.id, count: ns.length, from: Math.min(...ns), to: Math.max(...ns) },
  })
}

async function lockWorkspace(tx: Tx, id: string): Promise<WorkspaceRow> {
  const [row] = await tx.select().from(workspaces).where(eq(workspaces.id, id)).for('update')
  if (!row) throw notFound()
  return row
}

async function teamLang(deps: WorkDeps, projectId: string): Promise<'th' | 'en'> {
  return (await projectLanguages(deps.db, deps.config, projectId)).team
}

/**
 * `POST /workspaces/:id/ops`: a person's edit (the same operations the AI uses). Made against `base`: when the head
 * moved meanwhile, operations on other elements apply on top; one on an element that changed since is refused
 * (409 `conflict`, with the ids) so the person can look again.
 */
export async function editWorkspace(deps: WorkDeps, me: Me, id: string, input: { base: number; rev: string; ops: WsOp[]; alternativeId?: string | null }): Promise<{ n: number | null; problems: string[]; onBase: boolean; rev: string | null }> {
  const lang = await teamLang(deps, (await visibleWorkspace(deps.db, me, id)).projectId)
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const ws = await lockWorkspace(ctx.tx, id)
    await requireEdit(ctx.tx, me, ws)
    const line = await lockAlternative(ctx.tx, ws, input.alternativeId)
    const headN = headOf(ws, line)
    if (input.base > headN && !(await versionOf(ctx.tx, ws.id, input.base).catch(() => null))) throw unprocessable('unknown_version')
    const baseV = await versionOf(ctx.tx, ws.id, input.base)
    const baseModel = WorkspaceModel.parse(baseV.model)
    // The base was rewritten by a fold since the page read it (security re-review of PR #187, N1: another tab of the
    // same person, still on what the version was before): what the fold changed counts as changed since too. The page
    // does not have that state any more, so every change of the folded version is taken (refusing rather than losing).
    // 1.98.0 (#187 review, R1): the revision is required now that several people edit a workspace.
    const refold = await refoldedSince(ctx.tx, ws.id, baseV, input.rev, line)
    if (input.base !== headN || refold.length) {
      const headV = input.base === headN ? baseV : await versionOf(ctx.tx, ws.id, headN)
      const moved = contentChangedIds(diffModels(baseModel, WorkspaceModel.parse(headV.model)))
      for (const id of contentChangedIds(refold)) moved.add(id)
      // Only a change of content clashes (1.97.0): a box someone only moved is not, and an operation that only moves a
      // box never clashes either (where a box sits is not what the other person changed).
      const onlyMoves = (o: WsOp) => o.op === 'update' && Object.keys(o.fields).length > 0 && Object.keys(o.fields).every((k) => k === 'pos')
      const clash = input.ops.filter((o) => !onlyMoves(o)).flatMap(opTargets).filter((x) => moved.has(x))
      if (clash.length) throw new HttpError(409, { error: 'invalid_state', reason: 'changed_since', ids: [...new Set(clash)], version: headN })
    }
    const head = await versionOf(ctx.tx, ws.id, headN)
    const r = applyOps(WorkspaceModel.parse(head.model), input.ops, 'person', kindsFor(ws.kind))
    if (!r.touched.length) throw unprocessable('ops_refused', r.problems)
    const n = await putVersion(ctx, ws, { model: r.model, ops: input.ops, source: 'edit', authorKind: 'person', authorId: me.id, summary: null, fold: true, line }, lang)
    // 1.98.1 (re-review of #193, N1): whether the edit went straight onto the version the page had, and the revision
    // it made. Only then may the page put its next queued edit, made on the same state, on top of this one: a result
    // that took in someone else's change must not become the base of an edit that never saw it.
    const onBase = input.base === headN && !refold.length
    return { n, problems: r.problems, onBase, rev: n === null ? null : modelRev(r.model) }
  })
}

/** The alternative a change goes on, locked (null: the main line); refused when it is not open. */
export async function lockAlternative(tx: Tx, ws: WorkspaceRow, id: string | null | undefined): Promise<AlternativeRow | null> {
  if (!id) return null
  const [a] = await tx
    .select()
    .from(workspaceAlternatives)
    .where(and(eq(workspaceAlternatives.id, id), eq(workspaceAlternatives.workspaceId, ws.id)))
    .for('update')
  if (!a) throw notFound()
  if (a.state !== 'open') throw invalidState('alternative_closed')
  return a
}

/** `POST /workspaces/:id/answers`: the requester's answers the model lacks come in as a version (one person's edit). */
export async function importAnswers(deps: WorkDeps, me: Me, id: string): Promise<{ n: number | null }> {
  const ws0 = await visibleWorkspace(deps.db, me, id)
  const qt = await questionsTaskOf(deps.db, ws0)
  const lang = await teamLang(deps, ws0.projectId)
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const ws = await lockWorkspace(ctx.tx, id)
    await requireEdit(ctx.tx, me, ws)
    if (ws.kind !== 'requirements') throw invalidState('no_new_answers')
    const head = await versionOf(ctx.tx, ws.id, ws.headN)
    const ops = answerOps(WorkspaceModel.parse(head.model), qt?.answers)
    if (!ops.length) throw invalidState('no_new_answers')
    const r = applyOps(WorkspaceModel.parse(head.model), ops, 'person')
    const summary = lang === 'th' ? `คำตอบจากผู้ขอ ${r.touched.length} ข้อ` : `${r.touched.length} answers from the requester`
    return { n: await putVersion(ctx, ws, { model: r.model, ops, source: 'answers', authorKind: 'person', authorId: me.id, summary, questionsTaskId: qt?.id ?? null }, lang) }
  })
}

/** `POST /workspaces/:id/restore`: a new version equal to version `n` (nothing is deleted). */
export async function restoreVersion(deps: WorkDeps, me: Me, id: string, n: number, alternativeId?: string | null): Promise<{ n: number | null }> {
  await visibleWorkspace(deps.db, me, id)
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const ws = await lockWorkspace(ctx.tx, id)
    await requireEdit(ctx.tx, me, ws)
    const line = await lockAlternative(ctx.tx, ws, alternativeId)
    const v = await versionOf(ctx.tx, ws.id, n)
    const lang = await teamLang(deps, ws.projectId)
    const summary = lang === 'th' ? `กลับไปใช้ฉบับ ${n}` : `Back to version ${n}`
    return { n: await putVersion(ctx, ws, { model: WorkspaceModel.parse(v.model), ops: [], source: 'restore', authorKind: 'person', authorId: me.id, summary, line }) }
  })
}

/**
 * `POST /workspaces/:id/agree`: marks version `n` agreed (ยืนยันฉบับนี้). Versions never change, so it stays as it is;
 * the next change makes a new version. The newest agreed version is the one the document and the next step use.
 */
export async function agreeVersion(deps: WorkDeps, me: Me, id: string, n: number): Promise<void> {
  await visibleWorkspace(deps.db, me, id)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const ws = await lockWorkspace(ctx.tx, id)
    await requireAgree(ctx.tx, me, ws)
    await agreeLocked(ctx, me, ws, n)
  })
}

/** Marks version `n` agreed (the workspace row locked, `me` allowed to agree). */
export async function agreeLocked(ctx: WorkCtx, me: Me, ws: WorkspaceRow, n: number): Promise<void> {
  const v = await versionOf(ctx.tx, ws.id, n)
  // Only the main line is agreed (1.93.0): an alternative is made the main line first ("use this alternative").
  if (v.alternativeId) throw invalidState('not_main_line')
  if ((ws.agreedN ?? 0) < n) await ctx.tx.update(workspaces).set({ agreedN: n, updatedAt: sql`now()` }).where(eq(workspaces.id, ws.id))
  if (v.agreedAt) return
  await ctx.tx.update(workspaceVersions).set({ agreedAt: sql`clock_timestamp()`, agreedBy: me.id }).where(eq(workspaceVersions.id, v.id))
  // L4 (security review of #189): the timeline says when the person agreeing also made the version, and as whose
  // task they acted (a review or an approval the design was turned on from).
  const line = await ctx.tx.select({ n: workspaceVersions.n, authorId: workspaceVersions.authorId, agreedAt: workspaceVersions.agreedAt, alternativeId: workspaceVersions.alternativeId }).from(workspaceVersions).where(and(eq(workspaceVersions.workspaceId, ws.id), lte(workspaceVersions.n, n)))
  const ownEdits = editedSinceAgreed(line, n, me.id)
  const task = await liveTask(ctx.tx, ws)
  const asTask = task && task.assigneeId === me.id ? task.type : null
  await recordEvent(ctx, {
    type: 'workspace.agreed',
    projectId: ws.projectId,
    workItemId: ws.workItemId,
    taskId: ws.taskId,
    reason: ownEdits ? 'own_edits' : null,
    payload: { workspaceId: ws.id, n, ownEdits, ...(asTask ? { asTask } : {}) },
  })
}

// ---------------------------------------------------------------------------------------------------------------
// The chat's bookkeeping (the turn itself is in turn.ts)

/**
 * Takes one of today's AI turns and the workspace's turn slot before the model is called: advisory locks on the person
 * and the workspace serialize parallel messages; refused with 429 (`turn_limit`) or 409 (`turn_running`). Records the
 * person's message. A taken turn counts even when the call fails (it may have been billed).
 */
export async function startTurn(db: Db, me: Me, ws: WorkspaceRow, text: string, alternativeId: string | null = null): Promise<{ messageId: string }> {
  const day = bangkokDay()
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`workspace-turn:person:${me.id}`}, 0))`)
    const [row] = await tx.select().from(workspaces).where(eq(workspaces.id, ws.id)).for('update')
    if (!row) throw notFound()
    if (turnBusy(row)) throw invalidState('turn_running')
    if ((await turnsLeft(tx, ws.id, me.id, day)) <= 0) throw new HttpError(429, { error: 'rate_limited', reason: 'turn_limit' })
    await tx.update(workspaces).set({ turnStartedAt: sql`now()`, turnPersonId: me.id }).where(eq(workspaces.id, ws.id))
    const [m] = await tx.insert(workspaceMessages).values({ workspaceId: ws.id, authorKind: 'person', personId: me.id, text: redactSecretsInProse(text), askedAi: true, day, alternativeId }).returning({ id: workspaceMessages.id })
    return { messageId: m!.id }
  })
}

/**
 * Takes one of today's AI turns for the SRS introduction (security review of #176, M3): counted as a chat turn is,
 * under the same lock, recorded as a message that is not shown in the chat. False when no turn is left.
 */
export async function takeIntroTurn(db: Db, me: Me, ws: WorkspaceRow): Promise<boolean> {
  const day = bangkokDay()
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`workspace-turn:person:${me.id}`}, 0))`)
    if ((await turnsLeft(tx, ws.id, me.id, day)) <= 0) return false
    await tx.insert(workspaceMessages).values({ workspaceId: ws.id, authorKind: 'person', personId: me.id, text: '', askedAi: true, day, purpose: 'intro' })
    return true
  })
}

export async function endTurn(db: Db, workspaceId: string): Promise<void> {
  await db.update(workspaces).set({ turnStartedAt: null, turnPersonId: null }).where(eq(workspaces.id, workspaceId))
}

/** The chat so far, for the AI's prompt: the last turns, oldest first. */
export async function recentChat(db: Conn, workspaceId: string, max = 12): Promise<{ authorKind: string; text: string }[]> {
  const rows = await db
    .select({ authorKind: workspaceMessages.authorKind, text: workspaceMessages.text })
    .from(workspaceMessages)
    .where(and(eq(workspaceMessages.workspaceId, workspaceId), eq(workspaceMessages.purpose, 'chat'), gte(workspaceMessages.createdAt, sql`now() - interval '30 days'`)))
    .orderBy(desc(workspaceMessages.createdAt))
    .limit(max)
  return rows.reverse()
}

export { requireEdit, lockWorkspace, liveTask, turnBusy }
