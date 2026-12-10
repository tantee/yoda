import {
  adaptDefinition,
  findTemplateTask,
  TIMESHEET_MAX_DAY_MINUTES,
  TIMESHEET_MAX_RANGE_DAYS,
  TIMESHEET_PREFS_DEFAULT,
  TIMESHEET_SETTINGS_DEFAULT,
  TIMESHEET_UNDO_HOURS,
  TimeEntry,
  type ActionCard,
  type ItemAdaptations,
  type Me,
  type TimeCategory,
  type TimeEntryInput,
  type TimeEntryPatch,
  type TimeEntrySource,
  type TimesheetAuditAction,
  type TimesheetAuditEntry,
  type TimesheetPrefs,
  type TimesheetSettings,
  type WorkflowTemplateDef,
} from '@yoda/shared'
import { and, asc, eq, gte, inArray, lte, ne, or, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { HttpError, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import {
  agendaItems,
  agendas,
  conversations,
  departmentSettings,
  discussions,
  meetingAttendees,
  messages,
  people,
  projectMembers,
  projects,
  streams,
  tasks,
  timeEntries,
  timesheetAudit,
  timesheetPrefs,
  workflowTemplates,
  workItems,
} from '../db/schema.js'
import { bangkokDate } from '../status/health.js'
import { canSeeProject } from '../work/queries.js'

export type Conn = Db | Tx
type EntryRow = typeof timeEntries.$inferSelect

/** 422 `invalid_state` with the reason the sheet and the chat explain. */
export const refused = (reason: 'future_date' | 'outside_edit_window' | 'day_over_limit' | 'invalid_link' | 'time_range' | 'range_too_long' | 'not_available' | 'too_many_rows') =>
  new HttpError(422, { error: 'invalid_state', reason })

// ---- dates (Asia/Bangkok calendar days as YYYY-MM-DD) ----

export const today = (): string => bangkokDate()

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

/** ISO weekday: 1 Monday … 7 Sunday. */
export function isoWeekday(date: string): number {
  const w = new Date(`${date}T00:00:00Z`).getUTCDay()
  return w === 0 ? 7 : w
}

export const mondayOf = (date: string): string => addDays(date, 1 - isoWeekday(date))

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)
}

/** Midnight (Asia/Bangkok) starting `date`, as a timestamp expression. */
export const dayStart = (date: string): SQL => sql`(${date}::date)::timestamp at time zone 'Asia/Bangkok'`

export function checkRange(from: string, to: string): void {
  const n = daysBetween(from, to)
  if (n < 0 || n > TIMESHEET_MAX_RANGE_DAYS) throw refused('range_too_long')
}

// ---- settings and prefs ----

export async function timesheetSettings(db: Conn): Promise<TimesheetSettings> {
  const [row] = await db.select({ t: departmentSettings.timesheet }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  return { ...TIMESHEET_SETTINGS_DEFAULT, ...(row?.t ?? {}) }
}

/** The earliest date a person may still change their own rows. */
export const editableFrom = (s: TimesheetSettings, day = today()): string => addDays(day, -s.editWindowDays)

export async function prefsOf(db: Conn, personId: string): Promise<TimesheetPrefs> {
  const [row] = await db.select().from(timesheetPrefs).where(eq(timesheetPrefs.personId, personId))
  if (row) return { reminder: row.reminder, reminderTime: row.reminderTime, weekly: row.weekly, days: row.days }
  return { reminder: (await timesheetSettings(db)).reminderDefault, ...TIMESHEET_PREFS_DEFAULT }
}

export async function savePrefs(db: Conn, personId: string, p: TimesheetPrefs): Promise<TimesheetPrefs> {
  const days = [...new Set(p.days)].sort()
  const values = { reminder: p.reminder, reminderTime: p.reminderTime, weekly: p.weekly, days, updatedAt: sql`now()` }
  await db.insert(timesheetPrefs).values({ personId, ...values }).onConflictDoUpdate({ target: timesheetPrefs.personId, set: values })
  return { ...p, days }
}

// ---- who sees whose rows (§7) ----

export type ViewScope = { admin: boolean; pmProjects: string[]; leadStreams: string[] }

export async function viewScope(db: Conn, me: Me): Promise<ViewScope> {
  if (!me.isStaff) return { admin: false, pmProjects: [], leadStreams: [] }
  const [pm, lead] = await Promise.all([
    db
      .select({ id: projectMembers.projectId })
      .from(projectMembers)
      .innerJoin(projects, eq(projects.id, projectMembers.projectId))
      // The shared space (งานส่วนกลาง) holds everyone's non-project time: a PM role there opens no one's rows (admins see them).
      .where(and(eq(projectMembers.personId, me.id), sql`'PM' = any(${projectMembers.roles})`, ne(projects.kind, 'shared'))),
    db.select({ id: streams.id }).from(streams).where(eq(streams.leadId, me.id)),
  ])
  return { admin: me.isAdmin, pmProjects: pm.map((r) => r.id), leadStreams: lead.map((r) => r.id) }
}

export const canViewTeam = (s: ViewScope): boolean => s.admin || s.pmProjects.length > 0 || s.leadStreams.length > 0

/** Rows `me` may read: their own, their PM projects', their streams' items', or every row for an admin. */
export function visibleRows(me: Me, s: ViewScope): SQL {
  if (s.admin) return sql`true`
  const parts: SQL[] = [eq(timeEntries.personId, me.id)]
  if (s.pmProjects.length) parts.push(inArray(timeEntries.projectId, s.pmProjects))
  if (s.leadStreams.length) {
    parts.push(sql`exists (select 1 from ${workItems} w where w.id = ${timeEntries.workItemId} and w.stream_id in (${sql.join(s.leadStreams.map((id) => sql`${id}::uuid`), sql`, `)}))`)
  }
  return or(...parts)!
}

// ---- reading ----

/** The template task titles of `taskIds` (Thai), as people see them on the task page. */
export async function taskLabels(db: Conn, taskIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(taskIds)]
  if (!ids.length) return new Map()
  const rows = await db
    .select({
      id: tasks.id,
      stepKey: tasks.stepKey,
      taskKey: tasks.templateTaskKey,
      templateId: sql<string>`coalesce(${tasks.templateId}, ${workItems.templateId})`,
      adaptations: workItems.adaptations,
    })
    .from(tasks)
    .innerJoin(workItems, eq(workItems.id, tasks.workItemId))
    .where(inArray(tasks.id, ids))
  const defIds = [...new Set(rows.map((r) => r.templateId))]
  const defs = new Map(
    defIds.length
      ? (await db.select({ id: workflowTemplates.id, def: workflowTemplates.definition }).from(workflowTemplates).where(inArray(workflowTemplates.id, defIds))).map((d) => [d.id, d.def as WorkflowTemplateDef])
      : [],
  )
  const out = new Map<string, string>()
  for (const r of rows) {
    const base = defs.get(r.templateId)
    const def = base ? adaptDefinition(base, r.adaptations as ItemAdaptations) : undefined
    const t = findTemplateTask(def, r.stepKey, r.taskKey)
    out.set(r.id, t?.title.th ?? r.taskKey)
  }
  return out
}

const person = alias(people, 'entry_person')

/**
 * Rows matching `where`, earliest day first, shaped for `me`: private notes only their own; a meeting's title only to
 * the row's owner, an admin, or someone who was in that meeting.
 */
export async function loadEntries(db: Conn, me: Me, where: SQL, opts: { limit?: number; settings?: TimesheetSettings } = {}): Promise<TimeEntry[]> {
  const q = db
    .select({
      e: timeEntries,
      personName: person.displayName,
      projectName: projects.name,
      workItemTitle: workItems.title,
      agendaTitle: agendas.title,
      agendaCreatedBy: agendas.createdBy,
      agendaChairId: agendas.chairId,
      // In that meeting (1.68.0: `meeting_attendees`, not the old `attendee_ids` mirror).
      agendaIn: sql<boolean>`exists (select 1 from ${meetingAttendees} where ${meetingAttendees.agendaId} = ${agendas.id} and ${meetingAttendees.personId} = ${me.id})`,
    })
    .from(timeEntries)
    .innerJoin(person, eq(person.id, timeEntries.personId))
    .leftJoin(projects, eq(projects.id, timeEntries.projectId))
    .leftJoin(workItems, eq(workItems.id, timeEntries.workItemId))
    .leftJoin(agendas, eq(agendas.id, timeEntries.agendaId))
    .where(where)
    .orderBy(asc(timeEntries.date), asc(timeEntries.startTime), asc(timeEntries.createdAt), asc(timeEntries.id))
  const rows = opts.limit ? await q.limit(opts.limit) : await q
  const labels = await taskLabels(db, rows.flatMap((r) => (r.e.taskId ? [r.e.taskId] : [])))
  const from = editableFrom(opts.settings ?? (await timesheetSettings(db)))
  return rows.map((r) => toEntry(r.e, me, from, { personName: r.personName, projectName: r.projectName, workItemTitle: r.workItemTitle, agendaTitle: r.agendaTitle !== null && (r.e.personId === me.id || me.isAdmin || r.agendaCreatedBy === me.id || r.agendaChairId === me.id || !!r.agendaIn) ? r.agendaTitle : null, taskLabel: r.e.taskId ? (labels.get(r.e.taskId) ?? null) : null }))
}

type Names = { personName: string; projectName: string | null; workItemTitle: string | null; agendaTitle: string | null; taskLabel: string | null }

function toEntry(e: EntryRow, me: Me, editableFromDate: string, n: Names): TimeEntry {
  const own = e.personId === me.id
  return TimeEntry.parse({
    id: e.id,
    personId: e.personId,
    personName: n.personName,
    date: e.date,
    minutes: e.minutes,
    startTime: e.startTime,
    endTime: e.endTime,
    projectId: e.projectId,
    projectName: n.projectName,
    workItemId: e.workItemId,
    workItemTitle: n.workItemTitle,
    taskId: e.taskId,
    taskLabel: n.taskLabel,
    agendaId: e.agendaId,
    agendaTitle: n.agendaTitle,
    category: e.category,
    description: e.description,
    // The private note is its writer's alone (§3.1): never to a PM, a lead or an admin.
    privateNote: own ? e.privateNote : null,
    source: e.source,
    createdById: e.createdBy,
    createdAt: e.createdAt.toISOString(),
    updatedAt: e.updatedAt.toISOString(),
    editable: me.isAdmin || (own && e.date >= editableFromDate),
  })
}

export async function myEntries(db: Conn, me: Me, from: string, to: string): Promise<TimeEntry[]> {
  checkRange(from, to)
  return loadEntries(db, me, and(eq(timeEntries.personId, me.id), gte(timeEntries.date, from), lte(timeEntries.date, to))!)
}

// ---- writing ----

type Links = { projectId: string | null; workItemId: string | null; taskId: string | null; agendaId: string | null }

/**
 * Checks and completes the links of a row: a task implies its item and project, an item its project; each must agree
 * and the project must be one `me` sees. `ai`: a project marked "do not send to AI" is refused (the chat never links
 * to one). A meeting only when `me` was invited, chaired or created it.
 */
export async function resolveLinks(db: Conn, me: Me, input: Partial<Links>, opts: { ai?: boolean } = {}): Promise<Links> {
  let projectId = input.projectId ?? null
  let workItemId = input.workItemId ?? null
  const taskId = input.taskId ?? null
  const agendaId = input.agendaId ?? null
  if (taskId) {
    const [t] = await db.select({ workItemId: tasks.workItemId, projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, taskId))
    if (!t || (workItemId && workItemId !== t.workItemId) || (projectId && projectId !== t.projectId)) throw refused('invalid_link')
    workItemId = t.workItemId
    projectId = t.projectId
  }
  if (workItemId) {
    const [w] = await db.select({ projectId: workItems.projectId }).from(workItems).where(eq(workItems.id, workItemId))
    if (!w || (projectId && projectId !== w.projectId)) throw refused('invalid_link')
    projectId = w.projectId
  }
  if (projectId) {
    const [p] = await db.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, projectId))
    if (!p || !(await canSeeProject(db, me, projectId))) throw refused('invalid_link')
    if (opts.ai && p.noAi) throw refused('not_available')
  }
  if (agendaId) {
    const [a] = await db
      .select({ createdBy: agendas.createdBy, chairId: agendas.chairId, inIt: sql<boolean>`exists (select 1 from ${meetingAttendees} where ${meetingAttendees.agendaId} = ${agendas.id} and ${meetingAttendees.personId} = ${me.id})` })
      .from(agendas)
      .where(eq(agendas.id, agendaId))
    if (!a || !(me.isAdmin || a.createdBy === me.id || a.chairId === me.id || a.inIt)) throw refused('invalid_link')
    // A meeting with a topic of a "do not send to AI" project is withheld from the chat as a whole (its title too).
    if (opts.ai && (await noAiAgendas(db, [agendaId])).size) throw refused('not_available')
  }
  return { projectId, workItemId, taskId, agendaId }
}

/**
 * Meetings withheld from the AI: a meeting of a project marked "do not send to AI" (1.68.0), or one with any topic of
 * such a project (its title, and rows linked to it, never reach the model).
 */
export async function noAiAgendas(
  db: Conn,
  agendaIds: (string | null | undefined)[],
): Promise<Set<string>> {
  const ids = [...new Set(agendaIds.filter((x): x is string => !!x))]
  if (!ids.length) return new Set()
  const byTopic = await db
    .selectDistinct({ id: agendaItems.agendaId })
    .from(agendaItems)
    .innerJoin(discussions, eq(discussions.id, agendaItems.discussionId))
    .innerJoin(projects, eq(projects.id, discussions.projectId))
    .where(and(inArray(agendaItems.agendaId, ids), eq(projects.noAi, true)))
  const byProject = await db
    .select({ id: agendas.id })
    .from(agendas)
    .innerJoin(projects, eq(projects.id, agendas.projectId))
    .where(and(inArray(agendas.id, ids), eq(projects.noAi, true)))
  return new Set([...byTopic, ...byProject].map((r) => r.id))
}

function checkTimes(start: string | null | undefined, end: string | null | undefined): void {
  if (start && end && end <= start) throw refused('time_range')
}

/** A date `me` may write for `owner`: not in the future, and inside the edit window unless an admin. */
function checkDate(date: string, me: Me, s: TimesheetSettings): void {
  const day = today()
  if (date > day) throw refused('future_date')
  if (!me.isAdmin && date < editableFrom(s, day)) throw refused('outside_edit_window')
}

/** One writer at a time per person, so two saves cannot both pass the day limit. */
const lockPerson = (tx: Tx, personId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`timesheet:${personId}`}))`)

async function checkDayTotals(tx: Tx, personId: string, adds: { date: string; minutes: number }[], excludeId?: string): Promise<void> {
  const dates = [...new Set(adds.map((a) => a.date))]
  if (!dates.length) return
  const rows = await tx
    .select({ date: timeEntries.date, minutes: sql<number>`coalesce(sum(${timeEntries.minutes}), 0)::int` })
    .from(timeEntries)
    .where(and(eq(timeEntries.personId, personId), inArray(timeEntries.date, dates), excludeId ? ne(timeEntries.id, excludeId) : undefined))
    .groupBy(timeEntries.date)
  const total = new Map(rows.map((r) => [r.date, Number(r.minutes)]))
  for (const a of adds) total.set(a.date, (total.get(a.date) ?? 0) + a.minutes)
  if ([...total.values()].some((m) => m > TIMESHEET_MAX_DAY_MINUTES)) throw refused('day_over_limit')
}

export type NewEntry = Omit<TimeEntryInput, 'source'> & { source: TimeEntrySource }

/**
 * The checks of `createEntries` without writing (the chat checks rows before its reply, then saves them with the
 * reply, where everything is checked again under the person's lock).
 */
export async function precheckEntries(db: Conn, me: Me, inputs: NewEntry[], opts: { ai?: boolean } = {}): Promise<void> {
  const s = await timesheetSettings(db)
  for (const i of inputs) {
    checkDate(i.date, me, s)
    checkTimes(i.startTime, i.endTime)
    await resolveLinks(db, me, i, opts)
  }
  const dates = [...new Set(inputs.map((i) => i.date))]
  const rows = await db
    .select({ date: timeEntries.date, minutes: sql<number>`coalesce(sum(${timeEntries.minutes}), 0)::int` })
    .from(timeEntries)
    .where(and(eq(timeEntries.personId, me.id), inArray(timeEntries.date, dates)))
    .groupBy(timeEntries.date)
  const total = new Map(rows.map((r) => [r.date, Number(r.minutes)]))
  for (const i of inputs) total.set(i.date, (total.get(i.date) ?? 0) + i.minutes)
  if ([...total.values()].some((m) => m > TIMESHEET_MAX_DAY_MINUTES)) throw refused('day_over_limit')
}

/** Saves `me`'s own rows (all checks first, then one insert); returns their ids in order. */
export async function createEntries(tx: Tx, me: Me, inputs: NewEntry[], opts: { ai?: boolean } = {}): Promise<string[]> {
  if (!me.isStaff) throw notFound()
  const s = await timesheetSettings(tx)
  const values: (typeof timeEntries.$inferInsert)[] = []
  for (const i of inputs) {
    checkDate(i.date, me, s)
    checkTimes(i.startTime, i.endTime)
    const links = await resolveLinks(tx, me, i, opts)
    values.push({
      personId: me.id,
      date: i.date,
      minutes: i.minutes,
      startTime: i.startTime ?? null,
      endTime: i.endTime ?? null,
      ...links,
      category: i.category,
      description: i.description.trim(),
      privateNote: i.privateNote ?? '',
      source: i.source,
      createdBy: me.id,
    })
  }
  await lockPerson(tx, me.id)
  await checkDayTotals(tx, me.id, inputs)
  if (!values.length) return []
  const rows = await tx.insert(timeEntries).values(values).returning({ id: timeEntries.id })
  return rows.map((r) => r.id)
}

/** A row `me` may change: their own inside the edit window, or any row for an admin (audited when not their own). */
async function writableRow(tx: Tx, me: Me, id: string): Promise<EntryRow> {
  const [row] = await tx.select().from(timeEntries).where(eq(timeEntries.id, id)).for('update')
  if (!row || (row.personId !== me.id && !me.isAdmin) || !me.isStaff) throw notFound()
  if (!me.isAdmin && row.date < editableFrom(await timesheetSettings(tx))) throw refused('outside_edit_window')
  return row
}

export async function updateEntry(tx: Tx, me: Me, id: string, patch: TimeEntryPatch, opts: { ai?: boolean } = {}): Promise<void> {
  const row = await writableRow(tx, me, id)
  // The chat never touches a row of a "do not send to AI" project.
  if (opts.ai && row.projectId && (await isNoAi(tx, row.projectId))) throw refused('not_available')
  const s = await timesheetSettings(tx)
  const date = patch.date ?? row.date
  if (patch.date !== undefined) checkDate(date, me, s)
  const startTime = patch.startTime !== undefined ? patch.startTime : row.startTime
  const endTime = patch.endTime !== undefined ? patch.endTime : row.endTime
  checkTimes(startTime, endTime)
  const linkTouched = ['projectId', 'workItemId', 'taskId', 'agendaId'].some((k) => k in patch)
  // Links are checked as the row's owner sees them (an admin correcting a row may only link what the owner could).
  const owner = row.personId === me.id ? me : await ownerAsMe(tx, row.personId)
  const links = linkTouched
    ? await resolveLinks(
        tx,
        owner,
        {
          projectId: patch.projectId !== undefined ? patch.projectId : row.projectId,
          workItemId: patch.workItemId !== undefined ? patch.workItemId : row.workItemId,
          taskId: patch.taskId !== undefined ? patch.taskId : row.taskId,
          agendaId: patch.agendaId !== undefined ? patch.agendaId : row.agendaId,
        },
        opts,
      )
    : null
  const minutes = patch.minutes ?? row.minutes
  await lockPerson(tx, row.personId)
  await checkDayTotals(tx, row.personId, [{ date, minutes }], row.id)
  const set: Partial<typeof timeEntries.$inferInsert> = {
    date,
    minutes,
    startTime,
    endTime,
    ...(links ?? {}),
    ...(patch.category !== undefined && { category: patch.category }),
    ...(patch.description !== undefined && { description: patch.description.trim() }),
    // Only the writer edits their private note; an admin's patch never reads or replaces it.
    ...(patch.privateNote !== undefined && row.personId === me.id && { privateNote: patch.privateNote }),
    updatedAt: new Date(),
  }
  await tx.update(timeEntries).set(set).where(eq(timeEntries.id, id))
  if (row.personId !== me.id) {
    await audit(tx, me.id, row.personId, 'update', { entryId: id, detail: { fields: Object.keys(patch).filter((k) => k !== 'privateNote') } })
  }
}

export async function deleteEntry(tx: Tx, me: Me, id: string, opts: { ai?: boolean } = {}): Promise<void> {
  const row = await writableRow(tx, me, id)
  if (opts.ai && row.projectId && (await isNoAi(tx, row.projectId))) throw refused('not_available')
  await tx.delete(timeEntries).where(eq(timeEntries.id, id))
  if (row.personId !== me.id) await audit(tx, me.id, row.personId, 'delete', { entryId: id, detail: { date: row.date, minutes: row.minutes } })
}

/**
 * The chat card's ยกเลิก: removes those of `entryIds` the chat saved for `me` in the last TIMESHEET_UNDO_HOURS, still
 * inside the edit window and not changed by hand since.
 */
export async function undoChatEntries(tx: Tx, me: Me, entryIds: string[]): Promise<number> {
  if (!entryIds.length) return 0
  const from = editableFrom(await timesheetSettings(tx))
  const rows = await tx
    .delete(timeEntries)
    .where(
      and(
        inArray(timeEntries.id, entryIds),
        eq(timeEntries.personId, me.id),
        eq(timeEntries.source, 'chat'),
        sql`${timeEntries.createdAt} > now() - make_interval(hours => ${TIMESHEET_UNDO_HOURS})`,
        sql`${timeEntries.updatedAt} = ${timeEntries.createdAt}`,
        me.isAdmin ? undefined : gte(timeEntries.date, from),
      ),
    )
    .returning({ id: timeEntries.id })
  return rows.length
}

/**
 * Undo the rows one chat reply saved (the web card and the LINE / Telegram quick reply): the message must be in one of
 * `me`'s own conversations and carry the timesheet card; only rows of that card are removed (`only` narrows them).
 */
export async function undoChatMessage(tx: Tx, me: Me, messageId: string, only?: string[]): Promise<number> {
  const [m] = await tx
    .select({ actions: messages.actions })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(eq(messages.id, messageId), eq(conversations.ownerId, me.id)))
  const card = ((m?.actions ?? []) as ActionCard[]).find((c) => c.type === 'timesheet_logged')
  if (!card || card.type !== 'timesheet_logged') return 0
  const ids = only ? card.entryIds.filter((id) => only.includes(id)) : card.entryIds
  return undoChatEntries(tx, me, ids)
}

/** Last week's rows into the week of `weekStart`, on days that have nothing yet, up to today (§3.5). */
export async function copyWeek(tx: Tx, me: Me, weekStart: string): Promise<number> {
  const monday = mondayOf(weekStart)
  const s = await timesheetSettings(tx)
  const day = today()
  const prev = await tx
    .select()
    .from(timeEntries)
    .where(and(eq(timeEntries.personId, me.id), gte(timeEntries.date, addDays(monday, -7)), lte(timeEntries.date, addDays(monday, -1))))
    .orderBy(asc(timeEntries.date), asc(timeEntries.createdAt))
  const taken = new Set(
    (await tx.select({ date: timeEntries.date }).from(timeEntries).where(and(eq(timeEntries.personId, me.id), gte(timeEntries.date, monday), lte(timeEntries.date, addDays(monday, 6))))).map((r) => r.date),
  )
  const inputs: NewEntry[] = []
  for (const r of prev) {
    const date = addDays(r.date, 7)
    if (taken.has(date) || date > day || (!me.isAdmin && date < editableFrom(s, day))) continue
    // A link the person no longer sees is dropped (the row stays, unlinked to that part).
    const ok = await resolveLinks(tx, me, { projectId: r.projectId, workItemId: r.workItemId, taskId: r.taskId }).then(
      () => true,
      () => false,
    )
    inputs.push({
      date,
      minutes: r.minutes,
      startTime: r.startTime,
      endTime: r.endTime,
      ...(ok ? { projectId: r.projectId, workItemId: r.workItemId, taskId: r.taskId } : {}),
      category: r.category as TimeCategory,
      description: r.description,
      source: 'manual',
    })
  }
  return (await createEntries(tx, me, inputs)).length
}

async function isNoAi(db: Conn, projectId: string): Promise<boolean> {
  const [p] = await db.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, projectId))
  return !!p?.noAi
}

async function ownerAsMe(db: Conn, personId: string): Promise<Me> {
  const [p] = await db.select().from(people).where(eq(people.id, personId))
  if (!p) throw notFound()
  return { id: p.id, username: p.username, displayName: p.displayName, email: p.email, isAdmin: p.isAdmin, isStaff: p.isAdmin || (p.staffOverride ?? p.lastSeenStaff) }
}

// ---- audit (D12) ----

export async function audit(
  db: Conn,
  actorId: string,
  subjectId: string,
  action: TimesheetAuditAction,
  more: { entryId?: string; detail?: Record<string, unknown> } = {},
): Promise<void> {
  await db.insert(timesheetAudit).values({
    actorId,
    subjectId,
    action,
    entryId: more.entryId ?? null,
    detail: more.detail ?? {},
  })
}

/**
 * Someone read other people's rows (a view or an export: an admin, a PM or a stream lead): one audit row per person
 * shown. The same read again within 10 minutes (same reader, person, action, range and filters) is not repeated, so a
 * reload does not flood the owner's list; a different range or filter is recorded.
 */
export async function auditRead(db: Conn, me: Me, subjectIds: string[], action: 'view' | 'export', detail: Record<string, unknown>): Promise<void> {
  const others = [...new Set(subjectIds)].filter((id) => id !== me.id)
  if (!others.length) return
  const d = JSON.stringify(detail)
  await db.execute(sql`
    insert into ${timesheetAudit} (actor_id, subject_id, action, detail)
    select ${me.id}::uuid, s.id, ${action}, ${d}::jsonb
    from unnest(${sql`array[${sql.join(others.map((id) => sql`${id}::uuid`), sql`, `)}]`}) as s(id)
    where not exists (
      select 1 from ${timesheetAudit} a
      where a.actor_id = ${me.id}::uuid and a.subject_id = s.id and a.action = ${action} and a.detail = ${d}::jsonb
        and a.created_at > now() - interval '10 minutes'
    )`)
}

/** Who else read or changed `me`'s rows in the last 90 days, newest first. */
export async function myAudit(db: Conn, me: Me): Promise<TimesheetAuditEntry[]> {
  const rows = await db
    .select({ id: timesheetAudit.id, actorName: people.displayName, action: timesheetAudit.action, at: timesheetAudit.createdAt })
    .from(timesheetAudit)
    .leftJoin(people, eq(people.id, timesheetAudit.actorId))
    .where(and(eq(timesheetAudit.subjectId, me.id), sql`${timesheetAudit.actorId} is distinct from ${me.id}::uuid`, sql`${timesheetAudit.createdAt} > now() - interval '90 days'`))
    .orderBy(sql`${timesheetAudit.createdAt} desc`)
    .limit(100)
  return rows.map((r) => ({ id: r.id, actorName: r.actorName ?? '—', action: r.action as TimesheetAuditAction, at: r.at.toISOString() }))
}
