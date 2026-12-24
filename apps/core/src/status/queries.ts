import {
  ClosedBoardPage,
  DepartmentStatus,
  DiscussionSummary,
  PersonLoad,
  ProjectStatus,
  ProjectStatusSummary,
  TimelineEvent,
  WeeklySummary,
  libraryStep,
  type BoardColumn,
  type ClosedBoardQuery,
  type LocalizedText,
  type Me,
  type WorkflowTemplateDef,
} from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNotNull, isNull, like, lt, or, sql, type SQL } from 'drizzle-orm'
import type { z } from 'zod'
import { forbidden, notFound } from '../auth/plugin.js'
import { departmentMonthUsage, monthUsage, projectsMonthSpend } from '../ai/gateway.js'
import type { Db } from '../db/client.js'
import {
  discussions,
  events,
  knowledgeEntries,
  people,
  projectMembers,
  projectRepos,
  projects,
  workflowTemplates,
  workItemRepos,
  workItems,
} from '../db/schema.js'
import { listProjectRepos } from '../gitlab/repos.js'
import { DAY_START } from '../work/assign.js'
import { canSeeProject } from '../work/queries.js'
import { requestAccess } from '../requests/service.js'
import { buildBoard, priorityRank, type BoardRow } from './board.js'
import { bangkokDate, computeHealth, HEALTH_RULES, type HealthItem } from './health.js'
import { isoWeek, weeklyRef } from './weekly.js'

type ProjectRow = { id: string; name: string; kind?: string; aiBudgetUsd: string | null }

type ItemRow = {
  id: string
  projectId: string
  templateId: string
  title: string
  currentStepKey: string | null
  overdue: boolean
  /** Whole days since the item's latest event (or its creation). */
  idleDays: number
}

type DiscussionRow = {
  id: string
  projectId: string | null
  workItemId: string | null
  workItemTitle: string | null
  question: string
  priority: string
  state: string
  createdAt: Date
  ageDays: number
}

const UNDECIDED = ['open', 'scheduled']
const days = (from: SQL) => sql<number>`floor(extract(epoch from (now() - ${from})) / 86400)::int`

const LAST_ACTIVITY = sql`coalesce((select max(e.created_at) from events e where e.work_item_id = ${workItems.id}), ${workItems.createdAt})`
/** Past its target date today (Asia/Bangkok). */
const overdueToday = () => sql<boolean>`coalesce(${workItems.targetDate} < ${bangkokDate()}::date, false)`

/** Active work items of the projects, with their idle days (latest event per item) and overdue flag. */
async function activeItems(db: Db, projectIds: string[]): Promise<ItemRow[]> {
  if (!projectIds.length) return []
  return db
    .select({
      id: workItems.id,
      projectId: workItems.projectId,
      templateId: workItems.templateId,
      title: workItems.title,
      currentStepKey: workItems.currentStepKey,
      overdue: overdueToday(),
      idleDays: days(LAST_ACTIVITY),
    })
    .from(workItems)
    // Keeps the join: with one table Drizzle leaves column names bare, and LAST_ACTIVITY's subquery would read its own `id`.
    .innerJoin(people, eq(people.id, workItems.ownerId))
    .where(and(inArray(workItems.projectId, projectIds), eq(workItems.state, 'active')))
    .orderBy(asc(workItems.createdAt), asc(workItems.id))
}

/** Open or scheduled discussions of the projects, oldest first. */
async function undecidedDiscussions(db: Db, projectIds: string[]): Promise<DiscussionRow[]> {
  if (!projectIds.length) return []
  return db
    .select({
      id: discussions.id,
      projectId: discussions.projectId,
      workItemId: discussions.workItemId,
      workItemTitle: workItems.title,
      question: discussions.question,
      priority: discussions.priority,
      state: discussions.state,
      createdAt: discussions.createdAt,
      ageDays: days(sql`${discussions.createdAt}`),
    })
    .from(discussions)
    .leftJoin(workItems, eq(workItems.id, discussions.workItemId))
    .where(and(inArray(discussions.projectId, projectIds), inArray(discussions.state, UNDECIDED)))
    .orderBy(asc(discussions.createdAt), asc(discussions.id))
}

/** Active work items with a failed GitLab issue sync, one row per item. */
async function syncFailures(db: Db, projectIds: string[]): Promise<(HealthItem & { projectId: string })[]> {
  if (!projectIds.length) return []
  return db
    .selectDistinct({ id: workItems.id, title: workItems.title, projectId: workItems.projectId })
    .from(workItemRepos)
    .innerJoin(workItems, eq(workItems.id, workItemRepos.workItemId))
    .where(
      and(inArray(workItems.projectId, projectIds), eq(workItemRepos.syncStatus, 'failed'), eq(workItems.state, 'active')),
    )
    .orderBy(asc(workItems.id))
}

const groupBy = <T, K>(rows: T[], key: (r: T) => K): Map<K, T[]> => {
  const out = new Map<K, T[]>()
  for (const r of rows) {
    const k = key(r)
    const list = out.get(k)
    if (list) list.push(r)
    else out.set(k, [r])
  }
  return out
}

const asItem = (r: { id: string; title: string }): HealthItem => ({ id: r.id, title: r.title })
const asDiscussionItem = (d: DiscussionRow): HealthItem => ({ id: d.id, title: d.question })

/** Health and counts of each project, from a fixed number of queries whatever the item count. */
async function summarize(
  db: Db,
  rows: ProjectRow[],
  spend: Map<string, number>,
): Promise<{ summaries: ProjectStatusSummary[]; discussions: DiscussionRow[] }> {
  const ids = rows.map((p) => p.id)
  const [items, discussionRows, failures] = await Promise.all([
    activeItems(db, ids),
    undecidedDiscussions(db, ids),
    syncFailures(db, ids),
  ])
  const steps = await stepNamesOf(db, items)
  const itemsBy = groupBy(items, (i) => i.projectId)
  const discussionsBy = groupBy(discussionRows, (d) => d.projectId)
  const failuresBy = groupBy(failures, (f) => f.projectId)

  const summaries = rows.map((p) => {
    const its = itemsBy.get(p.id) ?? []
    const ds = discussionsBy.get(p.id) ?? []
    const budget = p.aiBudgetUsd === null ? null : Number(p.aiBudgetUsd)
    const spent = spend.get(p.id) ?? 0
    const overdue = its.filter((i) => i.overdue)
    const { health, reasons } = computeHealth({
      stuck: its.filter((i) => i.idleDays >= HEALTH_RULES.stuckDays).map(asItem),
      urgentOpen: ds.filter((d) => d.priority === 'urgent' && d.ageDays >= HEALTH_RULES.urgentDiscussionDays).map(asDiscussionItem),
      syncFailed: (failuresBy.get(p.id) ?? []).map(asItem),
      overdue: overdue.map(asItem),
      highOpen: ds.filter((d) => d.priority === 'high' && d.ageDays >= HEALTH_RULES.highDiscussionDays).map(asDiscussionItem),
      // Like the gateway's budget warning, a zero budget gives no ratio.
      aiRatio: budget !== null && budget > 0 ? spent / budget : null,
    })
    const countsByStep: Record<string, number> = {}
    const stepNames: Record<string, LocalizedText> = {}
    for (const i of its) {
      if (!i.currentStepKey) continue
      countsByStep[i.currentStepKey] = (countsByStep[i.currentStepKey] ?? 0) + 1
      stepNames[i.currentStepKey] ??= steps.get(i.templateId)?.get(i.currentStepKey) ?? addedStepName(i.currentStepKey) ?? { th: i.currentStepKey, en: i.currentStepKey }
    }
    return ProjectStatusSummary.parse({
      projectId: p.id,
      name: p.name,
      kind: p.kind ?? 'project',
      health,
      reasons,
      activeItems: its.length,
      overdueItems: overdue.length,
      openDiscussions: ds.length,
      countsByStep,
      stepNames,
      aiSpendUsd: spent,
      aiBudgetUsd: budget,
    })
  })
  return { summaries, discussions: discussionRows }
}

const projectCols = { id: projects.id, name: projects.name, kind: projects.kind, aiBudgetUsd: projects.aiBudgetUsd }

/** Staff only. Active projects the caller can see (every active project for admins): the shared space, then by name. */
export async function getDepartmentStatus(db: Db, me: Me): Promise<DepartmentStatus> {
  if (!me.isStaff) throw forbidden()
  const sharedFirst = sql`${projects.kind} = 'shared' desc`
  const rows: ProjectRow[] = me.isAdmin
    ? await db.select(projectCols).from(projects).where(eq(projects.status, 'active')).orderBy(sharedFirst, asc(projects.name), asc(projects.id))
    : await db
        .select(projectCols)
        .from(projects)
        .innerJoin(projectMembers, and(eq(projectMembers.projectId, projects.id), eq(projectMembers.personId, me.id)))
        .where(eq(projects.status, 'active'))
        .orderBy(sharedFirst, asc(projects.name), asc(projects.id))
  const [spend, department] = await Promise.all([projectsMonthSpend(db, rows.map((r) => r.id)), departmentMonthUsage(db)])
  const { summaries } = await summarize(db, rows, spend)
  const sum = (f: (s: ProjectStatusSummary) => number) => summaries.reduce((n, s) => n + f(s), 0)
  return DepartmentStatus.parse({
    projects: summaries,
    totals: {
      activeItems: sum((s) => s.activeItems),
      overdueItems: sum((s) => s.overdueItems),
      openDiscussions: sum((s) => s.openDiscussions),
      aiSpendUsd: sum((s) => s.aiSpendUsd),
    },
    departmentAiSpendUsd: department.costUsd,
  })
}

/** The name of a step added to an item from the library (`added-<library>`): it is in no template. */
const addedStepName = (key: string) => (key.startsWith('added-') ? libraryStep(key.slice('added-'.length))?.name : undefined)

/** Step names (by template id, then step key) of the templates `items` use. */
async function stepNamesOf(db: Db, items: ItemRow[]): Promise<Map<string, Map<string, LocalizedText>>> {
  const templateIds = [...new Set(items.map((i) => i.templateId))]
  if (!templateIds.length) return new Map()
  const defs = await db
    .select({ id: workflowTemplates.id, definition: workflowTemplates.definition })
    .from(workflowTemplates)
    .where(inArray(workflowTemplates.id, templateIds))
  return new Map(defs.map((d) => [d.id, new Map((d.definition as WorkflowTemplateDef).steps.map((s) => [s.key, s.name]))]))
}

/** A task of the item's current step that still counts (no attempt a send-back or reopen left behind). */
const CURRENT_TASKS = sql`from tasks t where t.work_item_id = ${workItems.id} and t.step_key = ${workItems.currentStepKey} and t.superseded_at is null`
const pendingProposal = (kind: SQL) =>
  sql`exists (select 1 from proposals p where p.work_item_id = ${workItems.id} and p.state = 'pending' and p.kind ${kind})`

/** The board of every active work item of the project, whoever owns it and whatever it waits for. */
async function projectBoard(db: Db, projectId: string): Promise<BoardColumn[]> {
  const rows: BoardRow[] = await db
    .select({
      id: workItems.id,
      templateId: workItems.templateId,
      adaptations: workItems.adaptations,
      title: workItems.title,
      priority: workItems.priority,
      targetDate: workItems.targetDate,
      currentStepKey: workItems.currentStepKey,
      ownerId: workItems.ownerId,
      ownerName: people.displayName,
      overdue: overdueToday(),
      idleDays: days(LAST_ACTIVITY),
      // A proposed person to confirm, or a task nobody holds (an open AI task is the AI's: it is working on it).
      waitsAssign: sql<boolean>`exists (select 1 ${CURRENT_TASKS} and (t.state = 'proposed' or (t.state in ('open', 'in_progress', 'submitted') and t.assignee_id is null and not (t.state = 'open' and t.executor = 'ai'))))`,
      // The step is done (the latest attempt of each task accepted), or its move is proposed.
      waitsStep: sql<boolean>`(${pendingProposal(sql`= 'step_advance'`)} or coalesce((select bool_and(l.state = 'accepted') from (select distinct on (t.template_task_key) t.state ${CURRENT_TASKS} order by t.template_task_key, t.attempt desc) l), false))`,
      // Staff XP proposals are not about the work, and not every member's to know.
      waitsPm: pendingProposal(sql`not in ('step_advance', 'xp_request', 'xp_question')`) as SQL<boolean>,
    })
    .from(workItems)
    .innerJoin(people, eq(people.id, workItems.ownerId))
    .where(and(eq(workItems.projectId, projectId), eq(workItems.state, 'active')))
    .orderBy(asc(workItems.createdAt), asc(workItems.id))
  const templateIds = [...new Set(rows.map((r) => r.templateId))]
  if (!templateIds.length) return []
  const defs = await db
    .select({ id: workflowTemplates.id, definition: workflowTemplates.definition })
    .from(workflowTemplates)
    .where(inArray(workflowTemplates.id, templateIds))
  return buildBoard(rows, new Map(defs.map((d) => [d.id, d.definition as WorkflowTemplateDef])))
}

/** When the item closed, in microseconds: its last done or cancelled event (its last change, for an item without one). */
const CLOSED_AT = sql`(extract(epoch from coalesce((select max(e.created_at) from events e where e.work_item_id = ${workItems.id} and e.type = 'work_item.' || ${workItems.state}), ${workItems.updatedAt})) * 1000000)::bigint`

/**
 * One page of the project's done or cancelled items, newest closed first. Loaded only when the board's status filter asks
 * for them: a project keeps every item it ever closed. For those who may read the project's status.
 */
export async function getClosedItems(db: Db, me: Me, projectId: string, query: z.infer<typeof ClosedBoardQuery>): Promise<ClosedBoardPage> {
  await requireStatusReader(db, me, projectId)
  const inState = and(eq(workItems.projectId, projectId), eq(workItems.state, query.state))
  const [at, afterId] = query.after?.split('.') ?? []
  const [rows, owners] = await Promise.all([
    db
      .select({
        id: workItems.id,
        title: workItems.title,
        priority: workItems.priority,
        state: workItems.state,
        ownerId: workItems.ownerId,
        ownerName: people.displayName,
        closed: sql<string>`${CLOSED_AT}::text`,
      })
      .from(workItems)
      .innerJoin(people, eq(people.id, workItems.ownerId))
      .where(
        and(
          inState,
          query.owner ? eq(workItems.ownerId, query.owner) : undefined,
          at && afterId ? sql`(${CLOSED_AT}, ${workItems.id}) < (${at}::bigint, ${afterId}::uuid)` : undefined,
        ),
      )
      .orderBy(desc(CLOSED_AT), desc(workItems.id))
      .limit(query.limit + 1),
    db
      .select({ id: people.id, name: people.displayName, n: sql<number>`count(*)::int` })
      .from(workItems)
      .innerJoin(people, eq(people.id, workItems.ownerId))
      .where(inState)
      .groupBy(people.id, people.displayName)
      .orderBy(asc(people.displayName), asc(people.id)),
  ])
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  return ClosedBoardPage.parse({
    items: page.map(({ closed, ...r }) => ({ ...r, closedAt: new Date(Number(closed) / 1000).toISOString() })),
    total: owners.reduce((n, o) => n + (!query.owner || o.id === query.owner ? o.n : 0), 0),
    next: rows.length > page.length && last ? `${last.closed}.${last.id}` : null,
    owners,
  })
}

/** Members with their roles and load across all projects (staff work only, as automatic assignment counts it). */
async function peopleLoad(db: Db, projectId: string): Promise<PersonLoad[]> {
  const rows = await db.execute<{
    person_id: string
    name: string
    roles: string[]
    open_tasks: number
    in_progress_tasks: number
    today_assigned: number
  }>(sql`
    SELECT m.person_id, p.display_name AS name, m.roles,
      (SELECT count(*) FROM tasks t
        WHERE t.role <> 'REQUESTER'
          AND ((t.assignee_id = p.id AND t.state = 'open') OR (t.proposed_assignee_id = p.id AND t.state = 'proposed'))
      )::int AS open_tasks,
      (SELECT count(*) FROM tasks t
        WHERE t.role <> 'REQUESTER' AND t.assignee_id = p.id AND t.state = 'in_progress'
      )::int AS in_progress_tasks,
      (SELECT count(*) FROM events e
        WHERE e.type = 'task.assigned'
          AND e.payload->>'auto' = 'true'
          AND e.payload->>'assigneeId' = p.id::text
          AND e.created_at >= ${DAY_START}
      )::int AS today_assigned
    FROM project_members m
    JOIN people p ON p.id = m.person_id
    WHERE m.project_id = ${projectId}
    ORDER BY p.display_name ASC, p.id ASC
  `)
  return rows.map((r) =>
    PersonLoad.parse({
      personId: r.person_id,
      name: r.name,
      roles: r.roles,
      openTasks: r.open_tasks,
      inProgressTasks: r.in_progress_tasks,
      todayAssigned: r.today_assigned,
    }),
  )
}

/**
 * `hideRequests`: leave out the events about requests not (yet) work (the shared space's inbox is not every member's).
 * By type, not by `request_id`: that turns null when a request is deleted, and its events must stay hidden.
 */
async function recentEvents(db: Db, projectId: string, hideRequests = false): Promise<TimelineEvent[]> {
  const rows = await db
    .select({ e: events, actorName: people.displayName, workItemTitle: workItems.title })
    .from(events)
    .leftJoin(people, eq(people.id, events.actorId))
    .leftJoin(workItems, eq(workItems.id, events.workItemId))
    .where(and(eq(events.projectId, projectId), hideRequests ? or(sql`${events.type} not like 'request.%'`, isNotNull(events.workItemId)) : undefined))
    .orderBy(desc(events.seq))
    .limit(30)
  return rows.map(({ e, actorName, workItemTitle }) =>
    TimelineEvent.parse({
      id: e.id,
      type: e.type,
      actorKind: e.actorKind,
      actorId: e.actorId,
      actorName: actorName ?? null,
      taskId: e.taskId,
      reason: e.reason,
      payload: e.payload,
      createdAt: e.createdAt.toISOString(),
      workItemId: e.workItemId,
      workItemTitle: workItemTitle ?? null,
    }),
  )
}

const toWeeklySummary = (prefix: string, row: typeof knowledgeEntries.$inferSelect): WeeklySummary =>
  WeeklySummary.parse({
    entryId: row.id,
    week: row.sourceRef!.slice(prefix.length),
    body: row.body,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
  })

/**
 * The project's weekly summaries (ref key `weekly:<projectId>:<week>`): `latest` is the newest summary of a
 * finished week (the Monday run's, or an older one), `inProgress` the regenerated draft of `currentWeek`, the
 * week still running. Either is null when there is none. ISO weeks (`YYYY-Www`) sort as text.
 */
export async function weeklySummaries(
  db: Db,
  projectId: string,
  currentWeek: string,
): Promise<{ latest: WeeklySummary | null; inProgress: WeeklySummary | null }> {
  const prefix = `weekly:${projectId}:`
  const live = [eq(knowledgeEntries.projectId, projectId), isNull(knowledgeEntries.supersededAt)]
  const [[latest], [inProgress]] = await Promise.all([
    db
      .select()
      .from(knowledgeEntries)
      .where(and(...live, like(knowledgeEntries.sourceRef, `${prefix}%`), lt(knowledgeEntries.sourceRef, weeklyRef(projectId, currentWeek))))
      .orderBy(desc(knowledgeEntries.sourceRef), desc(knowledgeEntries.createdAt))
      .limit(1),
    db
      .select()
      .from(knowledgeEntries)
      .where(and(...live, eq(knowledgeEntries.sourceRef, weeklyRef(projectId, currentWeek))))
      .orderBy(desc(knowledgeEntries.createdAt))
      .limit(1),
  ])
  return {
    latest: latest ? toWeeklySummary(prefix, latest) : null,
    inProgress: inProgress ? toWeeklySummary(prefix, inProgress) : null,
  }
}

/** Staff who can see the project (403 for requesters, 404 for non-members and unknown ids). */
async function requireStatusReader(db: Db, me: Me, projectId: string): Promise<ProjectRow> {
  if (!me.isStaff) throw forbidden()
  const [project] = await db.select(projectCols).from(projects).where(eq(projects.id, projectId))
  if (!project || !(await canSeeProject(db, me, projectId))) throw notFound()
  return project
}

export async function getProjectStatus(
  db: Db,
  me: Me,
  projectId: string,
  opts: { aiConfigured: boolean; now?: Date },
): Promise<ProjectStatus> {
  const project = await requireStatusReader(db, me, projectId)
  const usage = await monthUsage(db, projectId)
  const currentWeek = isoWeek(opts.now ?? new Date())
  const { summaries, discussions: ds } = await summarize(db, [project], new Map([[projectId, usage.costUsd]]))
  const [columns, load, timeline, repos, weekly] = await Promise.all([
    projectBoard(db, projectId),
    peopleLoad(db, projectId),
    recentEvents(db, projectId, project.kind === 'shared' && !(await requestAccess(db, me, projectId)).see),
    listProjectRepos(db, projectId),
    weeklySummaries(db, projectId, currentWeek),
  ])
  const open = [...ds]
    .sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority) || a.createdAt.getTime() - b.createdAt.getTime())
    .slice(0, 20)
    .map((d) =>
      DiscussionSummary.parse({
        id: d.id,
        question: d.question,
        priority: d.priority,
        state: d.state,
        workItemId: d.workItemId,
        workItemTitle: d.workItemTitle,
        createdAt: d.createdAt.toISOString(),
      }),
    )
  return ProjectStatus.parse({
    ...summaries[0],
    board: columns,
    people: load,
    recentEvents: timeline,
    discussions: open,
    repos,
    weeklySummary: weekly.latest,
    weeklyInProgress: weekly.inProgress,
    currentWeek,
    aiConfigured: opts.aiConfigured,
  })
}
