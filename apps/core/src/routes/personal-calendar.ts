import { PersonalEntriesQuery, PersonalEntryCreate, PersonalEntryDeleteQuery, PersonalEntryPatch, PersonalLogQuery } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireStaff } from '../auth/plugin.js'
import { createEntry, deleteEntry, myEntries, myEntryLog, requireOwnEntry, toEntry, updateEntry } from '../meetings/personal.js'
import { confirmPersonalCard } from '../meetings/personal-confirm.js'

const IdParams = z.object({ id: z.string().uuid() })

/**
 * นัดหมายส่วนตัว (1.71.0): the caller's own calendar entries. Staff only, and only ever the caller's own: another
 * person's entry (an admin's too) is 404. Every change is in the caller's own history (`/me/calendar-entries/log`).
 */
export function personalCalendarRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

  app.get('/me/calendar-entries', async (request) => {
    requireStaff(request)
    const q = PersonalEntriesQuery.parse(request.query)
    return myEntries(db(), request.me, q.from, q.to)
  })

  app.get('/me/calendar-entries/log', async (request) => {
    requireStaff(request)
    return myEntryLog(db(), request.me, PersonalLogQuery.parse(request.query))
  })

  app.get('/me/calendar-entries/:id', async (request) => {
    requireStaff(request)
    return toEntry(await requireOwnEntry(db(), request.me, IdParams.parse(request.params).id))
  })

  app.post('/me/calendar-entries', async (request, reply) => {
    requireStaff(request)
    const body = PersonalEntryCreate.parse(request.body)
    const me = request.me
    return reply.status(201).send(await db().transaction((tx) => createEntry(tx, me, body, 'web')))
  })

  app.patch('/me/calendar-entries/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = PersonalEntryPatch.parse(request.body)
    const me = request.me
    return db().transaction((tx) => updateEntry(tx, me, id, body, 'web'))
  })

  app.delete('/me/calendar-entries/:id', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const q = PersonalEntryDeleteQuery.parse(request.query)
    const me = request.me
    await db().transaction((tx) => deleteEntry(tx, me, id, q, 'web'))
    return reply.status(204).send()
  })

  /**
   * ยืนยัน on a calendar card the secretary prepared in one of the caller's own conversations (`n`: its place among the
   * reply's calendar cards), optionally as edited in the dialog (`entry`: a create body). Once.
   */
  app.post('/messages/:id/personal-entry', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = z.object({ n: z.number().int().min(0).max(2).default(0), entry: z.unknown().optional() }).parse(request.body ?? {})
    const me = request.me
    const { entryId, card } = await db().transaction((tx) => confirmPersonalCard(tx, me, id, body.n, body.entry))
    return { entryId, card }
  })
}
