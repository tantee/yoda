import { FREE_TIME_MAX_DAYS, type FreeSlot, type FreeTimeQuery, type Me } from '@yoda/shared'
import { and, eq, gt, inArray, lt, ne } from 'drizzle-orm'
import { forbidden, HttpError } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agendas, meetingAttendees, people } from '../db/schema.js'
import { awayIntervals, findFreeSlots, type Interval } from './freetime.js'
import { personalOccurrences } from './personal.js'
import { awayBetween, holidaySet, officeHours } from './planning.js'
import { bangkokInstant, plusDays } from './recurrence.js'
import { staffAmong } from './service.js'

type Conn = Db | Tx

/**
 * Busy time per person over a range (§4.5): meetings not cancelled that they accepted or have not answered (a
 * declined one is free), their away periods and (1.71.0) their personal entries that count as busy. Times only:
 * nothing of what the meetings or entries are.
 */
export async function busyTimes(db: Conn, personIds: readonly string[], from: string, to: string, excludeId?: string): Promise<Map<string, Interval[]>> {
  const out = new Map<string, Interval[]>()
  if (!personIds.length) return out
  const start = bangkokInstant(from, '00:00')
  const end = bangkokInstant(plusDays(to, 1), '00:00')
  const rows = await db
    .select({ personId: meetingAttendees.personId, at: agendas.meetingAt, ends: agendas.endsAt })
    .from(meetingAttendees)
    .innerJoin(agendas, eq(agendas.id, meetingAttendees.agendaId))
    .where(
      and(
        inArray(meetingAttendees.personId, [...personIds]),
        ne(meetingAttendees.response, 'declined'),
        ne(agendas.state, 'cancelled'),
        lt(agendas.meetingAt, end),
        gt(agendas.endsAt, start),
        excludeId ? ne(agendas.id, excludeId) : undefined,
      ),
    )
  // No row cap: a silent cut would make busy people look free (review L5). Both callers bound the people (30 + 30)
  // and the days (14), so this stays small.
  const push = (id: string, i: Interval) => out.set(id, [...(out.get(id) ?? []), i])
  for (const r of rows) push(r.personId, { start: r.at.getTime(), end: r.ends.getTime() })
  const hours = await officeHours(db)
  for (const a of await awayBetween(db, personIds, from, to)) for (const i of awayIntervals(a, hours)) push(a.personId, i)
  // นัดหมายส่วนตัว (1.71.0): entries that count as busy, as times only.
  for (const o of await personalOccurrences(db, personIds, from, to, { busyOnly: true })) push(o.row.personId, { start: o.start.getTime(), end: o.end.getTime() })
  return out
}

/**
 * `POST /meetings/free-time` and the chat's `find_free_time`: the caller is always required. At most
 * `FREE_TIME_MAX_DAYS` days; only staff are looked at (others are dropped, as attendees are).
 */
export async function findFreeTime(db: Conn, me: Me, q: FreeTimeQuery, now: Date = new Date()): Promise<FreeSlot[]> {
  if (!me.isStaff) throw forbidden()
  const days = (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 + 1
  if (days > FREE_TIME_MAX_DAYS) throw new HttpError(422, { error: 'invalid_state', reason: 'range_too_long' })
  const required = await staffAmong(db, [me.id, ...q.personIds])
  const optionalIds = (await staffAmong(db, q.optionalIds)).filter((id) => !required.includes(id))
  const names = optionalIds.length ? new Map((await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, optionalIds))).map((p) => [p.id, p.name])) : new Map<string, string>()
  const busy = await busyTimes(db, [...required, ...optionalIds], q.from, q.to, q.excludeId)
  return findFreeSlots({
    required: required.length ? required : [me.id],
    optional: optionalIds.map((id) => ({ id, name: names.get(id) ?? '' })),
    busy,
    minutes: q.minutes,
    from: q.from,
    to: q.to,
    hours: await officeHours(db),
    holidays: await holidaySet(db, q.from, q.to),
    now: now.getTime(),
  })
}
