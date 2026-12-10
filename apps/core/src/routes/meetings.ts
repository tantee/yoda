import { CalendarQuery, MeetingCancel, MeetingConflictQuery, MeetingPatch, MeetingPrefs, MeetingRespond } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireStaff } from '../auth/plugin.js'
import { getAgenda } from '../discussions/agendas.js'
import { calendarEvents } from '../meetings/calendar.js'
import { confirmMeetingCard, confirmMeetingResponse } from '../meetings/confirm.js'
import {
  canSeeMeetingContents,
  cancelMeeting,
  getMeetingPrefs,
  meetingConflicts,
  meetingIcs,
  putMeetingPrefs,
  requireMeetingVisible,
  respondMeeting,
  updateMeeting,
} from '../meetings/service.js'
import { runWork } from '../work/context.js'

const IdParams = z.object({ id: z.string().uuid() })

/** การประชุม and ปฏิทิน (1.68.0). Staff only: requesters get 403 before any lookup. */
export function meetingRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  const asPerson = (id: string) => ({ id, kind: 'person' as const })

  /** Edit a meeting (creator, chair, the project's PMs, admins); attendees hear about a new time or place. */
  app.patch('/agendas/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = MeetingPatch.parse(request.body)
    const me = request.me
    await runWork(app.deps, asPerson(me.id), (ctx) => updateMeeting(ctx, me, id, body))
    return getAgenda(db(), me, id)
  })

  app.post('/agendas/:id/cancel', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = MeetingCancel.parse(request.body ?? {})
    const me = request.me
    await runWork(app.deps, asPerson(me.id), (ctx) => cancelMeeting(ctx, me, id, body))
    return getAgenda(db(), me, id)
  })

  /** The caller's own answer (ตอบรับ / ไม่แน่ใจ / ปฏิเสธ). */
  app.post('/agendas/:id/response', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = MeetingRespond.parse(request.body)
    const me = request.me
    await runWork(app.deps, asPerson(me.id), (ctx) => respondMeeting(ctx, me, id, body))
    return getAgenda(db(), me, id)
  })

  /** One meeting as an .ics file to add to another calendar (no attendee addresses). */
  app.get('/agendas/:id/meeting.ics', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const row = await requireMeetingVisible(db(), request.me, id)
    // Outside a project meeting's project: the title and time only (review M1).
    const full = await canSeeMeetingContents(db(), request.me, row)
    const ics = await meetingIcs(db(), full ? row : { ...row, description: '', location: '', onlineUrl: null }, 'PUBLISH', app.deps.config.portalUrl)
    reply.header('content-type', 'text/calendar; charset=utf-8')
    reply.header('content-disposition', 'attachment; filename="meeting.ics"')
    reply.header('cache-control', 'no-store')
    return reply.send(ics)
  })

  /** Who is busy at that time (warn, never block). */
  app.post('/meetings/conflicts', async (request) => {
    requireStaff(request)
    return meetingConflicts(db(), request.me, MeetingConflictQuery.parse(request.body))
  })

  app.get('/calendar', async (request) => {
    requireStaff(request)
    return calendarEvents(db(), request.me, CalendarQuery.parse(request.query))
  })

  app.get('/me/meeting-prefs', async (request) => {
    requireStaff(request)
    return getMeetingPrefs(db(), request.me)
  })

  app.put('/me/meeting-prefs', async (request) => {
    requireStaff(request)
    return putMeetingPrefs(db(), request.me, MeetingPrefs.parse(request.body))
  })

  /**
   * นัดเลย on the chat's meeting card: books it (optionally as edited in the dialog: the body is a `MeetingCreate`),
   * once. → the meeting.
   */
  app.post('/messages/:id/meeting', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = z.object({ meeting: z.unknown().optional() }).parse(request.body ?? {})
    const me = request.me
    const agendaId = await runWork(app.deps, asPerson(me.id), (ctx) => confirmMeetingCard(ctx, me, id, body.meeting))
    return reply.status(201).send(await getAgenda(db(), me, agendaId))
  })

  /** ยืนยัน on an answer card the secretary prepared (review L6): the person's own answer, saved once. */
  app.post('/messages/:id/meeting-response', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { agendaId } = z.object({ agendaId: z.string().uuid() }).parse(request.body ?? {})
    const me = request.me
    await runWork(app.deps, asPerson(me.id), (ctx) => confirmMeetingResponse(ctx, me, id, { agendaId }))
    return reply.status(204).send()
  })
}
