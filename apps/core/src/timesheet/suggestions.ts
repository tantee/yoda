import { MEETING_MINUTES_DEFAULT, TimesheetSuggestion, type Me, type SuggestionKind, type TimeCategory } from '@yoda/shared'
import { and, eq, gte, inArray, lt, ne, sql } from 'drizzle-orm'
import { runMinutes } from '../agent-tasks/budget.js'
import {
  agendas,
  agentRuns,
  agentTasks,
  discussionResponses,
  discussions,
  events,
  meetingAttendees,
  mergeRequests,
  projectMembers,
  projects,
  tasks,
  timeEntries,
  timeEntryDismissals,
  topicActions,
  workItems,
} from '../db/schema.js'
import { addDays, dayStart, noAiAgendas, taskLabels, type Conn } from './service.js'

/** What a task's work usually is, for the row's category. */
export function categoryOf(type: string, role: string): TimeCategory {
  if (type === 'review' || type === 'approval') return 'review'
  switch (role) {
    case 'DEV':
      return 'dev'
    case 'QC':
      return 'test'
    case 'BA':
    case 'SA':
      return 'design'
    case 'OPS':
      return 'ops'
    default:
      return 'other'
  }
}

type Draft = Omit<TimesheetSuggestion, 'date' | 'projectName' | 'workItemTitle' | 'taskLabel'>

/**
 * Candidate rows for `me` on `date` (§3.3), built by SQL from what Yoda already knows: meetings, tasks they moved,
 * runner runs they own, merge requests on items where they hold a task, topics they answered, meeting actions they
 * finished. No AI. Signals already logged that day (same meeting, task or item) or dismissed are left out.
 * `ai`: for the chat, rows of "do not send to AI" projects are left out entirely.
 */
export async function suggestionsFor(db: Conn, me: Me, date: string, opts: { ai?: boolean } = {}): Promise<TimesheetSuggestion[]> {
  if (!me.isStaff) return []
  const from = dayStart(date)
  const to = dayStart(addDays(date, 1))
  const out = new Map<string, Draft>()
  const add = (d: Draft) => {
    if (!out.has(d.key)) out.set(d.key, d)
  }

  // Meetings the person was in that day (invited and not declined, or created with no row of their own), not
  // cancelled: their real length (1.68.0; agendas from before it last an hour).
  const meetings = await db
    .select({ id: agendas.id, title: agendas.title, meetingAt: agendas.meetingAt, endsAt: agendas.endsAt })
    .from(agendas)
    .where(
      and(
        gte(agendas.meetingAt, from),
        lt(agendas.meetingAt, to),
        ne(agendas.state, 'cancelled'),
        sql`(exists (select 1 from ${meetingAttendees} where ${meetingAttendees.agendaId} = ${agendas.id} and ${meetingAttendees.personId} = ${me.id} and ${meetingAttendees.response} <> 'declined') or (${agendas.createdBy} = ${me.id} and not exists (select 1 from ${meetingAttendees} where ${meetingAttendees.agendaId} = ${agendas.id} and ${meetingAttendees.personId} = ${me.id})))`,
      ),
    )
  for (const m of meetings) {
    const minutes = Math.max(5, Math.round((m.endsAt.getTime() - m.meetingAt.getTime()) / 300_000) * 5) || MEETING_MINUTES_DEFAULT
    add({ key: `meeting:${m.id}`, kind: 'meeting', projectId: null, workItemId: null, taskId: null, agendaId: m.id, category: 'meeting', description: m.title, minutes, runnerMinutes: null })
  }

  // Tasks the person moved that day (any event they made on a task).
  const moved = await db
    .selectDistinct({ taskId: tasks.id, workItemId: tasks.workItemId, projectId: tasks.projectId, type: tasks.type, role: tasks.role })
    .from(events)
    .innerJoin(tasks, eq(tasks.id, events.taskId))
    .where(and(eq(events.actorId, me.id), gte(events.createdAt, from), lt(events.createdAt, to)))
  for (const t of moved) {
    add({ key: `task:${t.taskId}`, kind: 'task', projectId: t.projectId, workItemId: t.workItemId, taskId: t.taskId, agendaId: null, category: categoryOf(t.type, t.role), description: '', minutes: null, runnerMinutes: null })
  }

  // Runner runs they own that started that day: their task's row gets the runner minutes as context.
  const runs = await db
    .select({
      taskId: agentRuns.taskId,
      agentTaskId: agentRuns.agentTaskId,
      minutes: sql<number>`coalesce(sum(${runMinutes}), 0)::int`,
      projectId: sql<string>`coalesce(${tasks.projectId}, ${agentTasks.projectId})`,
      workItemId: sql<string | null>`coalesce(${tasks.workItemId}, ${agentTasks.workItemId})`,
      type: tasks.type,
      role: tasks.role,
      goal: agentTasks.goal,
    })
    .from(agentRuns)
    .leftJoin(tasks, eq(tasks.id, agentRuns.taskId))
    .leftJoin(agentTasks, eq(agentTasks.id, agentRuns.agentTaskId))
    .where(and(eq(agentRuns.ownerId, me.id), gte(agentRuns.startedAt, from), lt(agentRuns.startedAt, to)))
    .groupBy(agentRuns.taskId, agentRuns.agentTaskId, tasks.projectId, agentTasks.projectId, tasks.workItemId, agentTasks.workItemId, tasks.type, tasks.role, agentTasks.goal)
  for (const r of runs) {
    const minutes = Number(r.minutes)
    if (r.taskId) {
      const key = `task:${r.taskId}`
      const known = out.get(key)
      if (known) known.runnerMinutes = (known.runnerMinutes ?? 0) + minutes
      else add({ key, kind: 'run', projectId: r.projectId, workItemId: r.workItemId, taskId: r.taskId, agendaId: null, category: categoryOf(r.type ?? '', r.role ?? ''), description: '', minutes: null, runnerMinutes: minutes })
    } else if (r.agentTaskId) {
      add({ key: `run:${r.agentTaskId}`, kind: 'run', projectId: r.projectId, workItemId: r.workItemId, taskId: null, agendaId: null, category: 'dev', description: `ดูแล agent: ${r.goal ?? ''}`.slice(0, 200).trim(), minutes: null, runnerMinutes: minutes })
    }
  }

  // Merge requests updated that day on items where the person holds a task.
  const mrs = await db
    .selectDistinct({ id: mergeRequests.id, title: mergeRequests.title, workItemId: workItems.id, projectId: workItems.projectId })
    .from(mergeRequests)
    .innerJoin(workItems, eq(workItems.id, mergeRequests.workItemId))
    .where(
      and(
        gte(mergeRequests.updatedAt, from),
        lt(mergeRequests.updatedAt, to),
        sql`exists (select 1 from ${tasks} t where t.work_item_id = ${workItems.id} and t.assignee_id = ${me.id})`,
      ),
    )
  for (const m of mrs) {
    add({ key: `mr:${m.id}`, kind: 'mr', projectId: m.projectId, workItemId: m.workItemId, taskId: null, agendaId: null, category: 'dev', description: `MR: ${m.title}`.slice(0, 200), minutes: null, runnerMinutes: null })
  }

  // Topics they answered (a position, a vote, a comment).
  const answered = await db
    .selectDistinct({ id: discussions.id, question: discussions.question, projectId: discussions.projectId, workItemId: discussions.workItemId })
    .from(discussionResponses)
    .innerJoin(discussions, eq(discussions.id, discussionResponses.discussionId))
    .where(and(eq(discussionResponses.authorId, me.id), gte(discussionResponses.createdAt, from), lt(discussionResponses.createdAt, to)))
  for (const d of answered) {
    add({ key: `discussion:${d.id}`, kind: 'discussion', projectId: d.projectId, workItemId: d.workItemId, taskId: null, agendaId: null, category: 'design', description: `หารือ: ${d.question}`.slice(0, 200), minutes: null, runnerMinutes: null })
  }

  // Meeting actions they finished.
  const done = await db
    .select({ id: topicActions.id, title: topicActions.title, projectId: topicActions.projectId, workItemId: topicActions.workItemId })
    .from(topicActions)
    .where(and(eq(topicActions.ownerId, me.id), eq(topicActions.state, 'done'), gte(topicActions.doneAt, from), lt(topicActions.doneAt, to)))
  for (const a of done) {
    add({ key: `action:${a.id}`, kind: 'action', projectId: a.projectId, workItemId: a.workItemId, taskId: null, agendaId: null, category: 'other', description: a.title.slice(0, 200), minutes: null, runnerMinutes: null })
  }

  let drafts = [...out.values()]
  if (!drafts.length) return []

  // Only projects the person still sees (a member, or any project for an admin); for the chat, none marked noAi.
  const pids = [...new Set(drafts.flatMap((d) => (d.projectId ? [d.projectId] : [])))]
  const visible = new Map<string, { name: string; noAi: boolean }>()
  if (pids.length) {
    const rows = await db
      .select({ id: projects.id, name: projects.name, noAi: projects.noAi })
      .from(projects)
      .where(and(inArray(projects.id, pids), me.isAdmin ? sql`true` : sql`exists (select 1 from ${projectMembers} m where m.project_id = ${projects.id} and m.person_id = ${me.id})`))
    for (const r of rows) visible.set(r.id, { name: r.name, noAi: r.noAi })
  }
  drafts = drafts.filter((d) => !d.projectId || (visible.has(d.projectId) && !(opts.ai && visible.get(d.projectId)!.noAi)))
  // For the chat, meetings with a topic of a "do not send to AI" project are left out (their titles included).
  if (opts.ai) {
    const withheld = await noAiAgendas(db, drafts.map((d) => d.agendaId))
    drafts = drafts.filter((d) => !d.agendaId || !withheld.has(d.agendaId))
  }

  // Already logged that day (the same meeting, task or item), or dismissed.
  const logged = await db
    .select({ taskId: timeEntries.taskId, workItemId: timeEntries.workItemId, agendaId: timeEntries.agendaId })
    .from(timeEntries)
    .where(and(eq(timeEntries.personId, me.id), eq(timeEntries.date, date)))
  const dismissed = new Set(
    (await db.select({ key: timeEntryDismissals.signalKey }).from(timeEntryDismissals).where(and(eq(timeEntryDismissals.personId, me.id), eq(timeEntryDismissals.date, date)))).map((r) => r.key),
  )
  const has = (k: 'taskId' | 'workItemId' | 'agendaId', v: string | null) => !!v && logged.some((l) => l[k] === v)
  drafts = drafts.filter((d) => {
    if (dismissed.has(d.key)) return false
    if (d.kind === 'meeting') return !has('agendaId', d.agendaId)
    if (d.taskId) return !has('taskId', d.taskId)
    if (d.kind === 'mr') return !has('workItemId', d.workItemId)
    return true
  })

  const itemIds = [...new Set(drafts.flatMap((d) => (d.workItemId ? [d.workItemId] : [])))]
  const titles = new Map(itemIds.length ? (await db.select({ id: workItems.id, title: workItems.title }).from(workItems).where(inArray(workItems.id, itemIds))).map((r) => [r.id, r.title]) : [])
  const labels = await taskLabels(db, drafts.flatMap((d) => (d.taskId ? [d.taskId] : [])))
  const order: SuggestionKind[] = ['meeting', 'task', 'run', 'mr', 'discussion', 'action']
  return drafts
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
    .map((d) => {
      const taskLabel = d.taskId ? (labels.get(d.taskId) ?? null) : null
      const workItemTitle = d.workItemId ? (titles.get(d.workItemId) ?? null) : null
      return TimesheetSuggestion.parse({
        ...d,
        date,
        projectName: d.projectId ? (visible.get(d.projectId)?.name ?? null) : null,
        workItemTitle,
        taskLabel,
        // A task's row reads as its title (the person edits it if they like).
        description: d.description || [taskLabel, workItemTitle].filter(Boolean).join(' · ').slice(0, 200) || 'งาน',
      })
    })
}

export async function dismissSuggestion(db: Conn, me: Me, date: string, key: string): Promise<void> {
  await db.insert(timeEntryDismissals).values({ personId: me.id, date, signalKey: key }).onConflictDoNothing()
}

