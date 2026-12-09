import { TIMESHEET_TEAM_MAX_ROWS, type Me, type ProjectTimesheet, type TimeCategory, type TimeEntry, type TimesheetScope, type TimesheetTeam, type TimesheetTeamQuery, type WorkItemTime } from '@yoda/shared'
import { and, asc, eq, gte, inArray, lte, sql } from 'drizzle-orm'
import { forbidden, notFound } from '../auth/plugin.js'
import { runMinutes } from '../agent-tasks/budget.js'
import { agentRuns, agentTasks, aiCalls, people, projectMembers, projects, streams, tasks, timeEntries, workItems } from '../db/schema.js'
import { auditRead, canViewTeam, checkRange, dayStart, loadEntries, refused, viewScope, visibleRows, type Conn } from './service.js'

const staffSql = sql`(${people.isAdmin} or coalesce(${people.staffOverride}, ${people.lastSeenStaff}))`

/** `GET /timesheet/scope`: what the team view may filter on (§7). */
export async function teamScope(db: Conn, me: Me): Promise<TimesheetScope> {
  const s = await viewScope(db, me)
  const team = canViewTeam(s)
  if (!team) return { canViewTeam: false, admin: false, projects: [], streams: [], people: [] }
  const projectRows = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(s.admin ? eq(projects.status, 'active') : s.pmProjects.length ? inArray(projects.id, s.pmProjects) : sql`false`)
    .orderBy(asc(projects.name))
  const streamRows = s.leadStreams.length || s.admin
    ? await db
        .select({ id: streams.id, name: streams.nameTh, projectId: streams.projectId, projectName: projects.name })
        .from(streams)
        .innerJoin(projects, eq(projects.id, streams.projectId))
        .where(s.admin ? sql`true` : inArray(streams.id, s.leadStreams))
        .orderBy(asc(projects.name), asc(streams.nameTh))
    : []
  // People whose rows the caller may see: every member of staff for an admin, else members of their PM projects and
  // of the projects of the streams they lead (themselves included).
  const projectIds = [...new Set([...s.pmProjects, ...streamRows.map((r) => r.projectId)])]
  const peopleRows = s.admin
    ? await db.select({ id: people.id, name: people.displayName }).from(people).where(staffSql).orderBy(asc(people.displayName))
    : await db
        .selectDistinct({ id: people.id, name: people.displayName })
        .from(people)
        .where(sql`${people.id} = ${me.id} or exists (select 1 from ${projectMembers} m where m.person_id = ${people.id} and m.project_id in (${sql.join(projectIds.length ? projectIds.map((id) => sql`${id}::uuid`) : [sql`null::uuid`], sql`, `)}))`)
        .orderBy(asc(people.displayName))
  return { canViewTeam: true, admin: s.admin, projects: projectRows, streams: streamRows, people: peopleRows }
}

/**
 * Rows the caller may see in a range, with the filters; private notes only their own. Every read of someone else's
 * rows is audited (D12, as approved: admins, PMs and stream leads alike). The totals cover every matching row; the
 * rows stop at TIMESHEET_TEAM_MAX_ROWS (`truncated`), and an export that would be cut is refused instead.
 */
export async function teamEntries(db: Conn, me: Me, q: TimesheetTeamQuery, purpose: 'view' | 'export'): Promise<TimesheetTeam> {
  checkRange(q.from, q.to)
  const s = await viewScope(db, me)
  if (!canViewTeam(s)) throw forbidden()
  const where = and(
    gte(timeEntries.date, q.from),
    lte(timeEntries.date, q.to),
    visibleRows(me, s),
    q.projectId ? eq(timeEntries.projectId, q.projectId) : undefined,
    q.personId ? eq(timeEntries.personId, q.personId) : undefined,
    q.category ? eq(timeEntries.category, q.category) : undefined,
    q.streamId ? sql`exists (select 1 from ${workItems} w where w.id = ${timeEntries.workItemId} and w.stream_id = ${q.streamId})` : undefined,
  )!
  const [count] = await db.select({ rows: sql<number>`count(*)::int`, minutes: sql<number>`coalesce(sum(${timeEntries.minutes}), 0)::int` }).from(timeEntries).where(where)
  const totalRows = Number(count?.rows ?? 0)
  const truncated = totalRows > TIMESHEET_TEAM_MAX_ROWS
  // A file that looks complete but is not would mislead: ask for a shorter range or more filters instead.
  if (purpose === 'export' && truncated) throw refused('too_many_rows')
  const entries = await loadEntries(db, me, where, { limit: TIMESHEET_TEAM_MAX_ROWS })
  await auditRead(db, me, entries.map((e) => e.personId), purpose, { from: q.from, to: q.to, projectId: q.projectId ?? null, streamId: q.streamId ?? null, personId: q.personId ?? null, category: q.category ?? null })
  return { entries, truncated, totalRows, totalMinutes: Number(count?.minutes ?? 0) }
}

const monthBounds = (month: string) => {
  const [y, m] = month.split('-').map(Number) as [number, number]
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
  return { first: `${month}-01`, next: `${next}-01` }
}

async function isPm(db: Conn, me: Me, projectId: string): Promise<boolean> {
  if (me.isAdmin) return true
  const [row] = await db
    .select({ one: sql<number>`1` })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, me.id), sql`'PM' = any(${projectMembers.roles})`))
  return !!row
}

/** The project tab เวลา: a month's hours by item, person and category, beside the month's AI cost and runner minutes. */
export async function projectTimesheet(db: Conn, me: Me, projectId: string, month: string): Promise<ProjectTimesheet> {
  const [p] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId))
  if (!p || !me.isStaff) throw notFound()
  if (!(await isPm(db, me, projectId))) throw forbidden()
  const { first, next } = monthBounds(month)
  const inMonth = and(eq(timeEntries.projectId, projectId), gte(timeEntries.date, first), sql`${timeEntries.date} < ${next}::date`)!
  const minutes = sql<number>`coalesce(sum(${timeEntries.minutes}), 0)::int`
  const [byItem, byPerson, byCategory, [ai], [runner]] = await Promise.all([
    db
      .select({ workItemId: timeEntries.workItemId, title: workItems.title, minutes })
      .from(timeEntries)
      .leftJoin(workItems, eq(workItems.id, timeEntries.workItemId))
      .where(inMonth)
      .groupBy(timeEntries.workItemId, workItems.title)
      .orderBy(sql`3 desc`),
    db
      .select({ personId: timeEntries.personId, name: people.displayName, minutes })
      .from(timeEntries)
      .innerJoin(people, eq(people.id, timeEntries.personId))
      .where(inMonth)
      .groupBy(timeEntries.personId, people.displayName)
      .orderBy(asc(people.displayName)),
    db.select({ category: timeEntries.category, minutes }).from(timeEntries).where(inMonth).groupBy(timeEntries.category).orderBy(sql`2 desc`),
    db
      .select({ usd: sql<string>`coalesce(sum(${aiCalls.costUsd}), 0)` })
      .from(aiCalls)
      .where(and(eq(aiCalls.projectId, projectId), gte(aiCalls.createdAt, dayStart(first)), sql`${aiCalls.createdAt} < ${dayStart(next)}`)),
    db
      .select({ minutes: sql<number>`coalesce(sum(${runMinutes}), 0)::int` })
      .from(agentRuns)
      .leftJoin(tasks, eq(tasks.id, agentRuns.taskId))
      .leftJoin(agentTasks, eq(agentTasks.id, agentRuns.agentTaskId))
      .where(and(sql`coalesce(${tasks.projectId}, ${agentTasks.projectId}) = ${projectId}`, gte(agentRuns.startedAt, dayStart(first)), sql`${agentRuns.startedAt} < ${dayStart(next)}`)),
  ])
  return {
    month,
    totalMinutes: byCategory.reduce((n, r) => n + Number(r.minutes), 0),
    byWorkItem: byItem.map((r) => ({ workItemId: r.workItemId, title: r.title, minutes: Number(r.minutes) })),
    byPerson: byPerson.map((r) => ({ personId: r.personId, name: r.name, minutes: Number(r.minutes) })),
    byCategory: byCategory.map((r) => ({ category: r.category as TimeCategory, minutes: Number(r.minutes) })),
    aiUsd: Math.round(Number(ai?.usd ?? 0) * 100) / 100,
    runnerMinutes: Number(runner?.minutes ?? 0),
  }
}

/** Everything spent on one item: people's hours, runner minutes, AI cost. Its project's PMs, its owner and admins. */
export async function workItemTime(db: Conn, me: Me, workItemId: string): Promise<WorkItemTime> {
  const [w] = await db.select({ projectId: workItems.projectId, ownerId: workItems.ownerId }).from(workItems).where(eq(workItems.id, workItemId))
  if (!w || !me.isStaff) throw notFound()
  if (w.ownerId !== me.id && !(await isPm(db, me, w.projectId))) throw forbidden()
  const [[h], [r], [a]] = await Promise.all([
    db.select({ minutes: sql<number>`coalesce(sum(${timeEntries.minutes}), 0)::int` }).from(timeEntries).where(eq(timeEntries.workItemId, workItemId)),
    db
      .select({ minutes: sql<number>`coalesce(sum(${runMinutes}), 0)::int` })
      .from(agentRuns)
      .leftJoin(tasks, eq(tasks.id, agentRuns.taskId))
      .leftJoin(agentTasks, eq(agentTasks.id, agentRuns.agentTaskId))
      .where(sql`coalesce(${tasks.workItemId}, ${agentTasks.workItemId}) = ${workItemId}`),
    db.select({ usd: sql<string>`coalesce(sum(${aiCalls.costUsd}), 0)` }).from(aiCalls).where(eq(aiCalls.workItemId, workItemId)),
  ])
  return { minutes: Number(h?.minutes ?? 0), runnerMinutes: Number(r?.minutes ?? 0), aiUsd: Math.round(Number(a?.usd ?? 0) * 100) / 100 }
}
