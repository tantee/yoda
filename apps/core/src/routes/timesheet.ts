import {
  IsoDate,
  MyTimesheet,
  ProjectTimesheet,
  TimeCategory,
  TimeEntryInput,
  TimeEntryPatch,
  TimesheetCopyWeek,
  TimesheetDismiss,
  TimesheetPrefs,
  TimesheetSettings,
  TimesheetTeam,
  TimesheetTeamQuery,
  TimesheetUndo,
  TIMESHEET_SETTINGS_DEFAULT,
  type Me,
} from '@yoda/shared'
import { eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { notFound, requireAdmin, requireStaff } from '../auth/plugin.js'
import { departmentSettings, timeEntries } from '../db/schema.js'
import { entryTable, timesheetXlsx, toCsv } from '../timesheet/export.js'
import { projectTimesheet, teamEntries, teamScope, workItemTime } from '../timesheet/reports.js'
import {
  copyWeek,
  createEntries,
  deleteEntry,
  editableFrom,
  loadEntries,
  myAudit,
  myEntries,
  prefsOf,
  savePrefs,
  timesheetSettings,
  today,
  undoChatMessage,
  updateEntry,
} from '../timesheet/service.js'
import { dismissSuggestion, suggestionsFor } from '../timesheet/suggestions.js'

const IdParams = z.object({ id: z.string().uuid() })
const Range = z.object({ from: IsoDate, to: IsoDate })
const DateQuery = z.object({ date: IsoDate.optional() })
const MonthQuery = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() })
const ExportQuery = TimesheetTeamQuery.extend({ format: z.enum(['csv', 'xlsx']), scope: z.enum(['me', 'team']) })
const TeamQuery = TimesheetTeamQuery.extend({ category: TimeCategory.optional() })

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/**
 * บันทึกงาน / Timesheet (1.66.0, docs/design/worklog-calendar-proposal.md §3, §7). Staff only: requesters get 403
 * on every route. A person writes only their own rows; PMs, stream leads and admins read the rows of their scope;
 * private notes reach their writer only; an admin's reads and changes of other people's rows are audited.
 */
export function timesheetRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const one = async (me: Me, id: string) => {
    const [e] = await loadEntries(db(), me, eq(timeEntries.id, id))
    if (!e) throw notFound()
    return e
  }

  app.get('/timesheet/entries', async (request) => {
    requireStaff(request)
    const { from, to } = Range.parse(request.query)
    const s = await timesheetSettings(db())
    return MyTimesheet.parse({ entries: await myEntries(db(), request.me, from, to), editableFrom: editableFrom(s), today: today() })
  })

  app.post('/timesheet/entries', async (request, reply) => {
    requireStaff(request)
    const input = TimeEntryInput.parse(request.body)
    const [id] = await db().transaction((tx) => createEntries(tx, request.me, [{ ...input, source: input.source ?? 'manual' }]))
    return reply.status(201).send(await one(request.me, id!))
  })

  app.patch('/timesheet/entries/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const patch = TimeEntryPatch.parse(request.body)
    await db().transaction((tx) => updateEntry(tx, request.me, id, patch))
    return one(request.me, id)
  })

  app.delete('/timesheet/entries/:id', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await db().transaction((tx) => deleteEntry(tx, request.me, id))
    return reply.status(204).send()
  })

  // The chat card's ยกเลิก (D3).
  app.post('/timesheet/undo', async (request) => {
    requireStaff(request)
    const { messageId, entryIds } = TimesheetUndo.parse(request.body)
    return { deleted: await db().transaction((tx) => undoChatMessage(tx, request.me, messageId, entryIds)) }
  })

  app.post('/timesheet/copy-week', async (request) => {
    requireStaff(request)
    const { weekStart } = TimesheetCopyWeek.parse(request.body)
    return { created: await db().transaction((tx) => copyWeek(tx, request.me, weekStart)) }
  })

  app.get('/timesheet/suggestions', async (request) => {
    requireStaff(request)
    const date = DateQuery.parse(request.query).date ?? today()
    return { date, suggestions: await suggestionsFor(db(), request.me, date) }
  })

  app.post('/timesheet/suggestions/dismiss', async (request, reply) => {
    requireStaff(request)
    const { date, key } = TimesheetDismiss.parse(request.body)
    await dismissSuggestion(db(), request.me, date, key)
    return reply.status(204).send()
  })

  app.get('/timesheet/prefs', async (request) => {
    requireStaff(request)
    return prefsOf(db(), request.me.id)
  })

  app.put('/timesheet/prefs', async (request) => {
    requireStaff(request)
    return savePrefs(db(), request.me.id, TimesheetPrefs.parse(request.body))
  })

  // Who else read or changed my rows (D12): transparency for the person.
  app.get('/timesheet/audit', async (request) => {
    requireStaff(request)
    return myAudit(db(), request.me)
  })

  app.get('/timesheet/scope', async (request) => {
    requireStaff(request)
    return teamScope(db(), request.me)
  })

  app.get('/timesheet/team', async (request) => {
    requireStaff(request)
    const q = TeamQuery.parse(request.query)
    return TimesheetTeam.parse(await teamEntries(db(), request.me, q, 'view'))
  })

  app.get('/timesheet/export', async (request, reply) => {
    requireStaff(request)
    const { format, scope, ...q } = ExportQuery.parse(request.query)
    const own = scope === 'me'
    const entries = own ? await myEntries(db(), request.me, q.from, q.to) : (await teamEntries(db(), request.me, q, 'export')).entries
    // Private notes only in the person's own export (they are theirs alone).
    const name = `timesheet-${own ? 'me' : 'team'}-${q.from}-${q.to}.${format}`
    reply.header('content-disposition', `attachment; filename="${name}"`)
    reply.header('cache-control', 'no-store')
    if (format === 'csv') return reply.type('text/csv; charset=utf-8').send(toCsv(entryTable(entries, { privateNotes: own })))
    return reply.type(XLSX_TYPE).send(Buffer.from(timesheetXlsx(entries, { privateNotes: own })))
  })

  app.get('/projects/:id/timesheet', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const month = MonthQuery.parse(request.query).month ?? today().slice(0, 7)
    return ProjectTimesheet.parse(await projectTimesheet(db(), request.me, id, month))
  })

  app.get('/work-items/:id/time', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return workItemTime(db(), request.me, id)
  })

  app.get('/admin/timesheet-settings', async (request) => {
    requireAdmin(request)
    return timesheetSettings(db())
  })

  app.put('/admin/timesheet-settings', async (request) => {
    requireAdmin(request)
    const body = TimesheetSettings.parse(request.body)
    const values = { timesheet: body, updatedBy: request.me.id, updatedAt: sql`now()` }
    await db().insert(departmentSettings).values({ id: 1, ...values }).onConflictDoUpdate({ target: departmentSettings.id, set: values })
    return { ...TIMESHEET_SETTINGS_DEFAULT, ...body }
  })
}
