import { ACTIVE_TASK_STATES, minutesToHours, TimeCategory, type ActionCard, type Me } from '@yoda/shared'
import { tool, type ToolSet } from 'ai'
import { and, desc, eq, gte, inArray, lte, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { HttpError } from '../auth/plugin.js'
import type { Db } from '../db/client.js'
import { agendas, projects, tasks, timeEntries, workItems } from '../db/schema.js'
import { ToolRefusal, type PendingAction } from '../secretary/tools.js'
import { addDays, createEntries, daysBetween, deleteEntry, editableFrom, loadEntries, noAiAgendas, precheckEntries, taskLabels, timesheetSettings, today, updateEntry, type NewEntry } from './service.js'
import { suggestionsFor } from './suggestions.js'

/** The "not linked to any work" choice under a timesheet question. */
export const NO_LINK = { th: 'ไม่ผูกกับงาน', en: 'Not linked to any work' }

const uuid = z.string().uuid()
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)

/** A refusal the model can act on (ask the person, fix the row), in plain words. */
function explain(err: unknown): never {
  if (err instanceof ToolRefusal) throw err
  if (err instanceof HttpError) {
    switch (err.body.reason) {
      case 'future_date':
        throw new ToolRefusal('That date is in the future. Time is logged for today or earlier.')
      case 'outside_edit_window':
        throw new ToolRefusal('That date is older than the edit window; an administrator can correct it from the team timesheet.')
      case 'day_over_limit':
        throw new ToolRefusal('That would put more than 16 hours on one day. Ask the person to check the hours.')
      case 'time_range':
        throw new ToolRefusal('The end time must be after the start time.')
      case 'not_available':
        throw new ToolRefusal('That project or meeting is marked "do not send to AI": save the row without a link, and tell the person they can link it on the timesheet page.')
      case 'invalid_link':
        throw new ToolRefusal('That task, work item, project or meeting does not fit together or is not one the person can see. Use the ids from timesheet_context.')
      case 'range_too_long':
        throw new ToolRefusal('That range is too long.')
    }
    if (err.statusCode === 404) throw new ToolRefusal('Not found, or not one of the person\'s own rows.')
  }
  console.warn(`timesheet tool failed: ${err instanceof Error ? err.message.split('\n')[0] : 'error'}`)
  throw new ToolRefusal('Something went wrong while doing that.')
}

const guard =
  <I, O>(fn: (input: I) => Promise<O>) =>
  async (input: I): Promise<O> => {
    try {
      return await fn(input)
    } catch (err) {
      explain(err)
    }
  }

/** Minutes to the nearest 5 (the sheet's step), at least 5. */
export const roundMinutes = (m: number): number => Math.max(5, Math.round(m / 5) * 5)

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** The refusal for a row, link or read outside a project bot's project. */
export const OTHER_PROJECT = 'This conversation is about one project only: rows of other projects are not read or changed here. The person can use the timesheet page or the main Yoda chat.'

/** Each of `agendaIds`'s project (null: a department meeting). */
export async function agendaProjects(db: Db, agendaIds: (string | null)[]): Promise<Map<string, string | null>> {
  const ids = [...new Set(agendaIds.filter((x): x is string => !!x))]
  if (!ids.length) return new Map()
  const rows = await db.select({ id: agendas.id, projectId: agendas.projectId }).from(agendas).where(inArray(agendas.id, ids))
  return new Map(rows.map((r) => [r.id, r.projectId]))
}

/**
 * The secretary's timesheet tools (บันทึกงาน, §3.2, §6): staff, the person's own conversation only, own rows only,
 * never a "do not send to AI" project. Rows are saved with the reply (D3: at once, with an undo card).
 * `projectId` (a project bot's conversation, PR #152 review): hard-scoped to that project in code, not only by the
 * prompt: only its rows are read, every new row is filed to it, and rows or links of another project are refused.
 */
export async function timesheetTools(db: Db, me: Me, pending: PendingAction[], ctx: { thai: boolean; projectId?: string | null }): Promise<ToolSet> {
  if (!me.isStaff) return {}
  const only = ctx.projectId ?? null
  let asked = false
  // Projects marked "do not send to AI": rows on them never reach the model.
  const noAi = new Set((await db.select({ id: projects.id }).from(projects).where(eq(projects.noAi, true))).map((r) => r.id))
  const hiddenProject = (projectId: string) => noAi.has(projectId)
  /** Rows the model never sees: on a noAi project, or linked to a meeting withheld from the AI. */
  async function visibleToAi<T extends { projectId: string | null; agendaId: string | null }>(rows: T[]): Promise<T[]> {
    const withheld = await noAiAgendas(db, rows.map((r) => r.agendaId))
    return rows.filter((r) => !(r.projectId && hiddenProject(r.projectId)) && !(r.agendaId && withheld.has(r.agendaId)))
  }
  /** Rows (or suggestions) of the scoped project only: on it, or on one of its meetings. Unscoped: all. */
  async function inScope<T extends { projectId: string | null; agendaId: string | null }>(rows: T[]): Promise<T[]> {
    if (!only) return rows
    const meeting = await agendaProjects(db, rows.map((r) => r.agendaId))
    return rows.filter((r) => (r.projectId ? r.projectId === only : !!r.agendaId && meeting.get(r.agendaId) === only))
  }

  /** The person's own open tasks and the ones that moved in the last two weeks, in projects the AI may see. */
  async function recentWork() {
    const since = sql`now() - interval '14 days'`
    const rows = await db
      .select({ taskId: tasks.id, workItemId: workItems.id, workItemTitle: workItems.title, projectId: projects.id, projectName: projects.name, state: tasks.state })
      .from(tasks)
      .innerJoin(workItems, eq(workItems.id, tasks.workItemId))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(eq(tasks.assigneeId, me.id), eq(projects.noAi, false), only ? eq(projects.id, only) : undefined, or(inArray(tasks.state, [...ACTIVE_TASK_STATES]), gte(tasks.updatedAt, since))))
      .orderBy(desc(tasks.updatedAt))
      .limit(25)
    const labels = await taskLabels(db, rows.map((r) => r.taskId))
    return rows.map((r) => ({ ...r, task: labels.get(r.taskId) ?? null }))
  }

  return {
    timesheet_context: tool({
      description:
        "What the person worked on, to fill their timesheet: for one day, what they already logged, Yoda's suggestions (meetings they attended, tasks they moved, runner runs, merge requests, topics), and their recent tasks with ids. Call it before log_time.",
      inputSchema: z.object({ date: isoDate.optional().describe('YYYY-MM-DD, Asia/Bangkok; default today') }),
      execute: guard(async ({ date }) => {
        const day = date ?? today()
        const s = await timesheetSettings(db)
        const logged = await loadEntries(db, me, and(eq(timeEntries.personId, me.id), eq(timeEntries.date, day))!)
        return {
          date: day,
          today: today(),
          editableFrom: editableFrom(s),
          logged: (await inScope(await visibleToAi(logged))).map((e) => ({ id: e.id, minutes: e.minutes, category: e.category, description: e.description, project: e.projectName, workItem: e.workItemTitle, task: e.taskLabel })),
          suggestions: (await inScope(await suggestionsFor(db, me, day, { ai: true }))).map((x) => ({
            kind: x.kind,
            projectId: x.projectId,
            project: x.projectName,
            workItemId: x.workItemId,
            workItem: x.workItemTitle,
            taskId: x.taskId,
            task: x.taskLabel,
            agendaId: x.agendaId,
            category: x.category,
            description: x.description,
            minutes: x.minutes,
          })),
          recentTasks: await recentWork(),
        }
      }),
    }),

    ask_timesheet_choice: tool({
      description:
        `Ask which work a piece of time belongs to, with 2 to 6 buttons (short labels such as "Project · work item") and a "${NO_LINK.en}" button added for you. Each button sends its label as the person's next message. Write the question in your reply text. One question per reply; save the clear pieces with log_time in the same reply.`,
      inputSchema: z.object({ choices: z.array(z.string().trim().min(1).max(80)).min(2).max(6) }),
      execute: async ({ choices }) => {
        if (asked) throw new ToolRefusal('Only one question per reply. Wait for the answer.')
        asked = true
        const labels = [...new Set(choices.map((c) => clip(c, 80)))]
        const card: ActionCard = { type: 'choice', purpose: 'timesheet', choices: [...labels, ctx.thai ? NO_LINK.th : NO_LINK.en] }
        pending.push(async () => card)
        return { status: 'prepared', note: 'The buttons are attached to your reply. Ask the question in one short sentence.' }
      },
    }),

    log_time: tool({
      description:
        "Save rows to the person's own timesheet (บันทึกงาน), one per piece of work: minutes (steps of 5), the Asia/Bangkok date, a category and a short description in the person's words; link the taskId, workItemId, projectId or agendaId from timesheet_context when it clearly matches, else leave them out. Saved with your reply; the person can undo from the card. Never guess a duration.",
      inputSchema: z.object({
        entries: z
          .array(
            z.object({
              date: isoDate,
              minutes: z.number().int().min(1).max(1440),
              startTime: hhmm.optional(),
              endTime: hhmm.optional(),
              projectId: uuid.optional(),
              workItemId: uuid.optional(),
              taskId: uuid.optional(),
              agendaId: uuid.optional(),
              category: TimeCategory,
              description: z.string().trim().min(1).max(500),
            }),
          )
          .min(1)
          .max(10),
      }),
      execute: guard(async ({ entries }) => {
        if (only) {
          // A project bot files every row to its project; a link elsewhere (or another project's meeting) is refused.
          if (entries.some((e) => e.projectId && e.projectId !== only)) throw new ToolRefusal(OTHER_PROJECT)
          const meeting = await agendaProjects(db, entries.map((e) => e.agendaId ?? null))
          if (entries.some((e) => e.agendaId && meeting.get(e.agendaId) !== only)) throw new ToolRefusal(OTHER_PROJECT)
        }
        // The task's and work item's project must then be this one too (precheckEntries: invalid_link).
        const rows: NewEntry[] = entries.map((e) => ({ ...e, ...(only && { projectId: only }), minutes: roundMinutes(e.minutes), source: 'chat' }))
        await precheckEntries(db, me, rows, { ai: true })
        pending.push(async (wctx) => {
          const ids = await createEntries(wctx.tx, me, rows, { ai: true })
          const saved = await loadEntries(wctx.tx, me, inArray(timeEntries.id, ids))
          return {
            type: 'timesheet_logged',
            entryIds: ids,
            rows: saved.map((e) => ({ date: e.date, label: clip([e.description, e.taskLabel ?? e.workItemTitle ?? e.agendaTitle, e.projectName].filter(Boolean).join(' · '), 200), minutes: e.minutes })),
            totalMinutes: saved.reduce((n, e) => n + e.minutes, 0),
          } satisfies ActionCard
        })
        const total = rows.reduce((n, r) => n + r.minutes, 0)
        return { status: 'prepared', note: `${rows.length} row(s), ${minutesToHours(total)} h, will be saved with your reply; a card shows them with an undo button. Say briefly what you saved.` }
      }),
    }),

    edit_time: tool({
      description: "Change or delete one of the person's own timesheet rows (ids from timesheet_context or my_timesheet). Applied with your reply.",
      inputSchema: z.object({
        entryId: uuid,
        delete: z.boolean().optional(),
        date: isoDate.optional(),
        minutes: z.number().int().min(1).max(1440).optional(),
        projectId: uuid.nullable().optional(),
        workItemId: uuid.nullable().optional(),
        taskId: uuid.nullable().optional(),
        category: TimeCategory.optional(),
        description: z.string().trim().min(1).max(500).optional(),
      }),
      execute: guard(async ({ entryId, delete: remove, ...patch }) => {
        const [row] = await db.select({ personId: timeEntries.personId, projectId: timeEntries.projectId, agendaId: timeEntries.agendaId, date: timeEntries.date }).from(timeEntries).where(eq(timeEntries.id, entryId))
        // Own rows only, even for an administrator (corrections of others' rows happen on the web, audited).
        if (!row || row.personId !== me.id) throw new ToolRefusal("Not found among the person's own rows.")
        if (!(await visibleToAi([row])).length) throw new ToolRefusal('That row belongs to a project or meeting marked "do not send to AI"; the person can change it on the timesheet page.')
        // A project bot changes its project's rows only, and never moves one out of it.
        if (only && (!(await inScope([row])).length || (patch.projectId !== undefined && patch.projectId !== only))) throw new ToolRefusal(OTHER_PROJECT)
        const fix = {
          ...patch,
          ...(patch.minutes !== undefined && { minutes: roundMinutes(patch.minutes) }),
          // A new task or work item link must be in the scoped project (checked as invalid_link).
          ...(only && (patch.taskId || patch.workItemId) && { projectId: only }),
        }
        pending.push(async (wctx) => {
          if (remove) await deleteEntry(wctx.tx, me, entryId, { ai: true })
          else await updateEntry(wctx.tx, me, entryId, fix, { ai: true })
          return { type: 'link', label: ctx.thai ? 'เปิดบันทึกงาน' : 'Open the timesheet', to: `/timesheet?date=${patch.date ?? row.date}` }
        })
        return { status: 'prepared', note: remove ? 'The row will be deleted with your reply.' : 'The change will be saved with your reply.' }
      }),
    }),

    my_timesheet: tool({
      description: "The person's own timesheet for a range (at most 62 days): rows and totals per day and project. Private notes and rows of \"do not send to AI\" projects are left out.",
      inputSchema: z.object({ from: isoDate, to: isoDate }),
      execute: guard(async ({ from, to }) => {
        const days = daysBetween(from, to)
        if (days < 0 || days > 62) throw new ToolRefusal('Ask for 62 days or fewer.')
        const rows = await inScope(await visibleToAi(await loadEntries(db, me, and(eq(timeEntries.personId, me.id), gte(timeEntries.date, from), lte(timeEntries.date, to))!)))
        const perDay = new Map<string, number>()
        const perProject = new Map<string, number>()
        for (const e of rows) {
          perDay.set(e.date, (perDay.get(e.date) ?? 0) + e.minutes)
          const p = e.projectName ?? 'ไม่ระบุโครงการ'
          perProject.set(p, (perProject.get(p) ?? 0) + e.minutes)
        }
        const all: string[] = []
        for (let d = from; d <= to; d = addDays(d, 1)) all.push(d)
        return {
          from,
          to,
          totalHours: minutesToHours(rows.reduce((n, e) => n + e.minutes, 0)),
          daysWithNothing: all.filter((d) => !perDay.has(d)),
          perDay: [...perDay.entries()].map(([date, m]) => ({ date, hours: minutesToHours(m) })),
          perProject: [...perProject.entries()].map(([project, m]) => ({ project, hours: minutesToHours(m) })),
          rows: rows.slice(0, 200).map((e) => ({ id: e.id, date: e.date, minutes: e.minutes, category: e.category, description: e.description, project: e.projectName, workItem: e.workItemTitle, task: e.taskLabel })),
        }
      }),
    }),
  }
}
